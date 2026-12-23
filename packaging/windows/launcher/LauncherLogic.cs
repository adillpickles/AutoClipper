using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace AutoClipper.Launcher
{
    public sealed class LaunchOptions
    {
        public int WebPort = LauncherLogic.DefaultWebPort;
        public int ApiPort = LauncherLogic.DefaultApiPort;
        public bool StrictPorts = false;
        public bool Mock = false;
        public string DataDir = null;
        public bool CustomDataDir = false;
        public string BrowserPath = null;
        public bool NoBrowser = false;
        public bool Repair = false;
    }

    /// <summary>Secrets for one server pair, with a fresh browser ticket at each window launch.</summary>
    public sealed class DesktopLaunchSession
    {
        public const string TokenVariable = "AUTOCLIPPER_DESKTOP_SESSION_TOKEN";
        public const string ChallengeHeader = "X-AutoClipper-Readiness-Challenge";
        public const string ProofHeader = "X-AutoClipper-Readiness-Proof";

        private readonly object _handoffLock = new object();
        private readonly string _apiOrigin;
        private readonly string _webOrigin;
        private readonly string _handoffPath;

        public readonly string Token = LauncherLogic.GenerateHexSalt(32);

        public DesktopLaunchSession(string apiOrigin, string webOrigin, string handoffPath)
        {
            _apiOrigin = apiOrigin;
            _webOrigin = webOrigin;
            _handoffPath = handoffPath;
        }

        // Keep the signing inputs in sync with autoclipper.api.desktop_session.
        public static string Sign(string token, string message)
        {
            using (HMACSHA256 hmac = new HMACSHA256(Encoding.UTF8.GetBytes(token)))
            {
                byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(message));
                return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
            }
        }

        public string ReadinessProof(string challenge)
        {
            return Sign(Token, "readiness:" + challenge);
        }

        public string WriteHandoff()
        {
            lock (_handoffLock)
            {
                long expiry = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 90;
                string payload = expiry.ToString(CultureInfo.InvariantCulture) + "." + LauncherLogic.GenerateHexSalt(16);
                string ticket = payload + "." + Sign(Token, "bootstrap:" + payload);
                LauncherLogic.EnsureProtectedDirectory(Path.GetDirectoryName(_handoffPath));
                // The browser navigates by posting a top-level form. Only the file path ends up
                // on its command line, and nothing sensitive is in the HTTP URL or referrer.
                string html = "<!doctype html><meta charset=\"utf-8\"><meta name=\"referrer\" content=\"no-referrer\">"
                    + "<title>Opening AutoClipper</title>"
                    + "<form method=\"post\" action=\"" + _apiOrigin + "/desktop-session\">"
                    + "<input type=\"hidden\" name=\"ticket\" value=\"" + ticket + "\">"
                    + "<input type=\"hidden\" name=\"destination\" value=\"" + _webOrigin + "\">"
                    + "<noscript><button>Open AutoClipper</button></noscript></form>"
                    + "<script>document.forms[0].submit()</script>";
                LauncherLogic.WriteProtectedFileAtomic(_handoffPath, html);
                return _handoffPath;
            }
        }

        public void DeleteHandoff()
        {
            lock (_handoffLock)
            {
                try { File.Delete(_handoffPath); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    /// <summary>Where browsers are looked for; tests pass fake folders and registry values.</summary>
    public sealed class BrowserEnvironment
    {
        public string ProgramFilesX86;
        public string ProgramFiles;
        public string LocalAppData;
        public Func<string, string[]> RegistryAppPaths;
        public Func<string, bool> FileExists;

        public static BrowserEnvironment Current()
        {
            BrowserEnvironment env = new BrowserEnvironment();
            env.ProgramFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            env.ProgramFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            env.LocalAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            env.RegistryAppPaths = LauncherLogic.ReadRegistryAppPaths;
            env.FileExists = File.Exists;
            return env;
        }
    }

    /// <summary>What the stamp in .venv records about the last finished setup.</summary>
    public sealed class EnvironmentStamp
    {
        public string Hash;
        public string Extras;
    }

    /// <summary>Recorded identity of the browser process AutoClipper launched for a profile.</summary>
    public sealed class BrowserProcessRecord
    {
        public int Pid;
        public long StartTicks;
        public string ExePath;
        public int SessionId;
        public string ProfileDir;
    }

    public enum EnvironmentState
    {
        Missing,
        Stale,
        Ready
    }

    /// <summary>A server that failed to start, with the log that explains why.</summary>
    public sealed class ServerStartException : Exception
    {
        public readonly string Stage;
        public readonly string LogPath;
        public readonly bool PortConflict;
        public readonly bool TimedOut;

        public ServerStartException(
            string stage, string message, string logPath, bool portConflict, bool timedOut = false)
            : base(message)
        {
            Stage = stage;
            LogPath = logPath;
            PortConflict = portConflict;
            TimedOut = timedOut;
        }

        /// <summary>
        /// Whether the backend stopped (or couldn't be run) in a way a broken Python environment
        /// explains, so the components are worth checking. A slow PC or a taken port isn't one.
        /// </summary>
        public bool MayBeBrokenComponents
        {
            get { return Stage == "backend" && !PortConflict && !TimedOut; }
        }
    }

    /// <summary>What a line of uv's output tells the setup window.</summary>
    public enum UvLineKind
    {
        Other,
        PackagesDownloaded,
        PackagesInstalled
    }

    /// <summary>
    /// One stretch of the setup bar: a download counted in bytes between two percentages, then
    /// two install steps (uv's "Prepared" and "Installed" lines).
    /// </summary>
    public sealed class SetupPhase
    {
        public readonly string What;
        public readonly int StartPercent;
        public readonly int EndPercent;
        public readonly int PreparedPercent;
        public readonly int InstalledPercent;
        public readonly string InstallingStatus;

        public SetupPhase(string what, int startPercent, int endPercent, int preparedPercent, int installedPercent, string installingStatus)
        {
            What = what;
            StartPercent = startPercent;
            EndPercent = endPercent;
            PreparedPercent = preparedPercent;
            InstalledPercent = installedPercent;
            InstallingStatus = installingStatus;
        }

        public int DownloadPercent(long doneBytes, long totalBytes)
        {
            if (totalBytes <= 0)
            {
                return StartPercent;
            }
            double fraction = Math.Max(0.0, Math.Min(1.0, doneBytes / (double)totalBytes));
            return StartPercent + (int)Math.Floor(fraction * (EndPercent - StartPercent));
        }

        public string DownloadStatus(long doneBytes, long totalBytes)
        {
            long totalMb = Math.Max(1, (long)Math.Round(totalBytes / (1024.0 * 1024.0)));
            long doneMb = Math.Max(0, Math.Min(totalMb, (long)Math.Floor(doneBytes / (1024.0 * 1024.0))));
            return string.Format(CultureInfo.InvariantCulture, "Downloading {0}: {1} of {2} MB", What, doneMb, totalMb);
        }
    }

    public static class LauncherLogic
    {
        // Fixed, unusual ports so the app's browser origin (and its local storage) stays the same
        // from launch to launch; they change only when another program already uses them.
        public const int DefaultWebPort = 47300;
        public const int DefaultApiPort = 47301;
        public const string ExtrasCaptions = "captions";
        public const string ExtrasNone = "none";

        /// <summary>
        /// Installs Python only inside the install folder: no python3.12.exe shim on PATH and no
        /// HKCU\Software\Python entry, which an uninstall would leave behind.
        /// </summary>
        public const string UvPythonInstallArguments = "python install 3.12 --no-bin --no-registry";
        public const string UvSyncArguments = "sync --locked --no-dev --extra captions";
        public const string UvSyncCoreArguments = "sync --locked --no-dev";

        /// <summary>Roughly what uv downloads for Python itself (it isn't in uv.lock).</summary>
        public const long PythonDownloadBytes = 21L * 1024 * 1024;
        /// <summary>Used when the payload has no setup-size.txt (a hand-built install).</summary>
        public const long DefaultPackageDownloadBytes = 255L * 1024 * 1024;
        /// <summary>Used when the payload's setup-size.txt doesn't record the captions packages.</summary>
        public const long DefaultCaptionsDownloadBytes = 70L * 1024 * 1024;
        /// <summary>uv unpacks what it downloads; its cache grows about this much per byte.</summary>
        public const double UnpackedBytesPerDownloadedByte = 3.0;
        public const int DownloadStartPercent = 8;
        public const int DownloadEndPercent = 70;
        public const string InstallingStatus = "Installing AutoClipper's components...";
        public const string CaptionsInstallingStatus = "Installing captions...";

        /// <summary>
        /// First launch: Python and the packages download from 8% to 70%, then install (72%, 76%).
        /// </summary>
        public static readonly SetupPhase ComponentsPhase =
            new SetupPhase("AutoClipper", DownloadStartPercent, DownloadEndPercent, 72, 76, InstallingStatus);

        /// <summary>
        /// The optional captions retry has its own stretch after that (76% to 84%), so the bar
        /// keeps moving forward and counts only the captions download.
        /// </summary>
        public static readonly SetupPhase CaptionsPhase =
            new SetupPhase("captions", 76, 82, 83, 84, CaptionsInstallingStatus);

        public const string RepairBlockedHeading = "Close AutoClipper first";
        public const string RepairBlockedMessage =
            "AutoClipper is still open, so it can't be repaired. Close it, then choose Modify again.";
        public const string DataFolderErrorMessage =
            "AutoClipper couldn't create its data folder. Check that your account can save files, then open it again.";

        /// <summary>Setup writes this into the install folder; it marks the folder as AutoClipper's.</summary>
        public const string InstallMarkerName = "autoclipper-install.marker";
        /// <summary>Exit code when setup or repair refuses an install folder it can't safely change.</summary>
        public const int UnsafeInstallFolderExitCode = 8;
        public const string RedirectedInstallFolderMessage =
            "Part of AutoClipper's install folder links somewhere else, so nothing was changed. Remove the link, then try again.";
        public const string UnmarkedInstallFolderMessage =
            "AutoClipper's install folder is missing a file, so nothing was changed. Run Setup again to fix it.";

        /// <summary>
        /// Folders that setup and repair delete or hand to uv, relative to the install folder.
        /// Parents come before children, so every component of every path gets checked.
        /// </summary>
        public static readonly string[] ManagedPaths =
        {
            "app",
            "runtime",
            @"runtime\uv",
            @"runtime\node",
            @"runtime\python",
            @"runtime\uv-cache",
            ".venv",
        };

        /// <summary>The setup question after setup succeeded without the optional captions.</summary>
        public const string CaptionsRetryQuestion =
            "AutoClipper installed without captions (details in setup.log).\n\n"
            + "Everything else works. To try again later, close AutoClipper, then open Windows Settings > "
            + "Apps > Installed apps and choose AutoClipper > Modify.\n\n"
            + "Try installing captions again now?";

        /// <summary>
        /// The short .env a desktop install starts with: the two Twitch keys and the chat salt
        /// (filled in on first launch). Every other setting keeps its default.
        /// </summary>
        public const string DesktopEnvTemplate =
            "# AutoClipper settings\n"
            + "# Paste your Twitch app's keys after the = signs, save, then reopen AutoClipper.\n"
            + "# Get them at https://dev.twitch.tv/console/apps\n"
            + "TWITCH_CLIENT_ID=\n"
            + "TWITCH_CLIENT_SECRET=\n"
            + "\n"
            + "# Made by AutoClipper. Leave it as it is.\n"
            + "AUTOCLIPPER_CHAT_HASH_SALT=\n";

        private static readonly Regex DownloadedPackagesRegex =
            new Regex(@"^\s*(?:Downloaded|Prepared)\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex InstalledPackagesRegex =
            new Regex(@"^\s*(?:Installed|Audited)\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex EnvLineRegex =
            new Regex(@"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$", RegexOptions.Compiled);

        public static LaunchOptions ParseArguments(string[] args, string defaultLocalAppData, string envDataDir)
        {
            LaunchOptions opts = new LaunchOptions();
            if (!string.IsNullOrEmpty(envDataDir) && envDataDir.Trim().Length > 0)
            {
                opts.DataDir = Path.GetFullPath(envDataDir.Trim());
                opts.CustomDataDir = true;
            }
            else
            {
                opts.DataDir = Path.Combine(defaultLocalAppData, "AutoClipper");
                opts.CustomDataDir = false;
            }

            if (args == null)
            {
                return opts;
            }

            for (int i = 0; i < args.Length; i++)
            {
                string raw = args[i];
                if (string.IsNullOrEmpty(raw))
                {
                    continue;
                }
                string flag = raw;
                string inlineValue = null;
                int eq = raw.IndexOf('=');
                if (eq > 0 && raw.StartsWith("--", StringComparison.Ordinal))
                {
                    flag = raw.Substring(0, eq);
                    inlineValue = raw.Substring(eq + 1);
                }

                string lower = flag.ToLowerInvariant();
                if (lower == "--web-port")
                {
                    string val = inlineValue != null ? inlineValue : NextArg(args, ref i, "--web-port");
                    opts.WebPort = ParsePort(val, "--web-port");
                }
                else if (lower == "--api-port")
                {
                    string val = inlineValue != null ? inlineValue : NextArg(args, ref i, "--api-port");
                    opts.ApiPort = ParsePort(val, "--api-port");
                }
                else if (lower == "--data-dir")
                {
                    string val = inlineValue != null ? inlineValue : NextArg(args, ref i, "--data-dir");
                    if (string.IsNullOrEmpty(val.Trim()))
                    {
                        throw new ArgumentException("--data-dir requires a non-empty folder path.");
                    }
                    opts.DataDir = Path.GetFullPath(val.Trim());
                    opts.CustomDataDir = true;
                }
                else if (lower == "--browser")
                {
                    string val = inlineValue != null ? inlineValue : NextArg(args, ref i, "--browser");
                    opts.BrowserPath = val.Trim();
                }
                else if (lower == "--mock")
                {
                    opts.Mock = true;
                }
                else if (lower == "--strict-ports")
                {
                    opts.StrictPorts = true;
                }
                else if (lower == "--no-browser")
                {
                    opts.NoBrowser = true;
                }
                else if (lower == "--repair")
                {
                    opts.Repair = true;
                }
                else
                {
                    throw new ArgumentException(string.Format(CultureInfo.InvariantCulture, "Unknown option: {0}", raw));
                }
            }

            if (opts.WebPort == opts.ApiPort)
            {
                throw new ArgumentException("Web port and API port must be different.");
            }
            return opts;
        }

        private static string NextArg(string[] args, ref int index, string flagName)
        {
            if (index + 1 >= args.Length)
            {
                throw new ArgumentException(string.Format(CultureInfo.InvariantCulture, "{0} requires a value.", flagName));
            }
            index++;
            return args[index];
        }

        public static int ParsePort(string text, string flagName)
        {
            int port;
            if (!int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out port)
                || port < 1 || port > 65535)
            {
                throw new ArgumentException(string.Format(
                    CultureInfo.InvariantCulture,
                    "{0} must be a port number between 1 and 65535.",
                    flagName));
            }
            return port;
        }

        public static string ComputeInstanceKey(string dataDir)
        {
            string normalized = Path.GetFullPath(dataDir).TrimEnd('\\', '/').ToLowerInvariant();
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
                StringBuilder sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++)
                {
                    sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return sb.ToString();
            }
        }

        /// <summary>
        /// Whether a program listens on <paramref name="port"/>, from Windows' own list, so nothing
        /// connects. Null when that list can't be read.
        /// </summary>
        public static bool? IsPortListening(int port)
        {
            try
            {
                IPEndPoint[] active = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
                for (int i = 0; i < active.Length; i++)
                {
                    if (active[i].Port == port)
                    {
                        return true;
                    }
                }
                return false;
            }
            catch
            {
                return null;
            }
        }

        public static bool IsPortAvailable(int port)
        {
            if (port < 1 || port > 65535)
            {
                return false;
            }
            // When the list can't be read, the direct bind probe below decides alone.
            if (IsPortListening(port) == true)
            {
                return false;
            }

            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
                return true;
            }
            catch (SocketException)
            {
                return false;
            }
            finally
            {
                if (listener != null)
                {
                    try { listener.Stop(); } catch { }
                }
            }
        }

        public static int PickAvailablePort(int preferred, ICollection<int> avoid, bool strict)
        {
            if (!avoid.Contains(preferred) && IsPortAvailable(preferred))
            {
                return preferred;
            }
            if (strict)
            {
                throw new InvalidOperationException(string.Format(
                    CultureInfo.InvariantCulture,
                    "Port {0} is already in use by another program.",
                    preferred));
            }
            for (int offset = 2; offset <= 40; offset++)
            {
                int candidate = preferred + offset;
                if (candidate <= 65535 && !avoid.Contains(candidate) && IsPortAvailable(candidate))
                {
                    return candidate;
                }
            }
            for (int attempt = 0; attempt < 10; attempt++)
            {
                TcpListener ephemeral = new TcpListener(IPAddress.Loopback, 0);
                try
                {
                    ephemeral.Start();
                    int chosen = ((IPEndPoint)ephemeral.LocalEndpoint).Port;
                    if (!avoid.Contains(chosen))
                    {
                        return chosen;
                    }
                }
                finally
                {
                    try { ephemeral.Stop(); } catch { }
                }
            }
            throw new InvalidOperationException("Could not find a free local port for AutoClipper.");
        }

        /// <summary>Whether a server's log says it couldn't bind its port.</summary>
        public static bool IsBindConflict(string logText)
        {
            if (string.IsNullOrEmpty(logText))
            {
                return false;
            }
            string lower = logText.ToLowerInvariant();
            return lower.Contains("address already in use")
                || lower.Contains("eaddrinuse")
                || lower.Contains("errno 10048")
                || lower.Contains("only one usage of each socket address")
                || lower.Contains("error while attempting to bind");
        }

        /// <summary>A random marker for this launch, echoed by both servers so readiness checks can't be fooled.</summary>
        public static string GenerateInstanceId()
        {
            return GenerateHexSalt(12);
        }

        public static string GenerateHexSalt(int byteCount)
        {
            byte[] bytes = new byte[byteCount];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(bytes);
            }
            StringBuilder sb = new StringBuilder(byteCount * 2);
            for (int i = 0; i < bytes.Length; i++)
            {
                sb.Append(bytes[i].ToString("x2", CultureInfo.InvariantCulture));
            }
            return sb.ToString();
        }

        public static string GetEnvValue(string envFilePath, string variableName)
        {
            if (!File.Exists(envFilePath))
            {
                return string.Empty;
            }
            string[] lines = File.ReadAllLines(envFilePath, Encoding.UTF8);
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i];
                if (i == 0 && line.Length > 0 && line[0] == '\uFEFF')
                {
                    line = line.Substring(1);
                }
                string trimmed = line.Trim();
                if (trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal))
                {
                    continue;
                }
                Match m = EnvLineRegex.Match(line);
                if (!m.Success)
                {
                    continue;
                }
                if (!string.Equals(m.Groups[1].Value, variableName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                string rawVal = m.Groups[2].Value.Trim();
                if (rawVal.Length >= 2)
                {
                    char first = rawVal[0];
                    char last = rawVal[rawVal.Length - 1];
                    if ((first == '"' && last == '"') || (first == '\'' && last == '\''))
                    {
                        return rawVal.Substring(1, rawVal.Length - 2).Trim();
                    }
                }
                int hashIdx = rawVal.IndexOf(" #", StringComparison.Ordinal);
                if (hashIdx >= 0)
                {
                    rawVal = rawVal.Substring(0, hashIdx).Trim();
                }
                return rawVal;
            }
            return string.Empty;
        }

        /// <summary>
        /// Create the user's .env from <paramref name="templateText"/> if needed, add a chat salt if
        /// it has none, and keep it readable by the current user only (it holds Twitch credentials).
        /// </summary>
        public static void EnsureUserEnvFile(string envFilePath, string templateText)
        {
            string dir = Path.GetDirectoryName(envFilePath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }

            if (!File.Exists(envFilePath))
            {
                WriteProtectedFileAtomic(envFilePath, string.IsNullOrEmpty(templateText) ? DesktopEnvTemplate : templateText);
            }

            string existingSalt = GetEnvValue(envFilePath, "AUTOCLIPPER_CHAT_HASH_SALT");
            if (string.IsNullOrEmpty(existingSalt))
            {
                SetEnvValue(envFilePath, "AUTOCLIPPER_CHAT_HASH_SALT", GenerateHexSalt(32));
            }
            ProtectUserFile(envFilePath);
        }

        public static void SetEnvValue(string envFilePath, string variableName, string newValue)
        {
            List<string> lines = new List<string>();
            if (File.Exists(envFilePath))
            {
                string[] existing = File.ReadAllLines(envFilePath, Encoding.UTF8);
                for (int i = 0; i < existing.Length; i++)
                {
                    string line = existing[i];
                    if (i == 0 && line.Length > 0 && line[0] == '\uFEFF')
                    {
                        line = line.Substring(1);
                    }
                    lines.Add(line);
                }
            }

            bool replaced = false;
            string entry = variableName + "=" + newValue;
            for (int i = 0; i < lines.Count; i++)
            {
                Match m = EnvLineRegex.Match(lines[i]);
                if (m.Success && string.Equals(m.Groups[1].Value, variableName, StringComparison.OrdinalIgnoreCase))
                {
                    lines[i] = entry;
                    replaced = true;
                    break;
                }
            }
            if (!replaced)
            {
                lines.Add(entry);
            }

            WriteProtectedFileAtomic(envFilePath, string.Join("\n", lines.ToArray()) + "\n");
        }

        private static FileSecurity CurrentUserOnlySecurity()
        {
            FileSecurity security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                security.AddAccessRule(new FileSystemAccessRule(
                    identity.User,
                    FileSystemRights.FullControl,
                    AccessControlType.Allow));
            }
            return security;
        }

        private static DirectorySecurity CurrentUserOnlyDirectorySecurity()
        {
            DirectorySecurity security = new DirectorySecurity();
            security.SetAccessRuleProtection(true, false);
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                security.AddAccessRule(new FileSystemAccessRule(
                    identity.User,
                    FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None,
                    AccessControlType.Allow));
            }
            return security;
        }

        /// <summary>Create <paramref name="dirPath"/> if needed and lock its DACL to the current user.</summary>
        public static void EnsureProtectedDirectory(string dirPath)
        {
            DirectorySecurity sec = CurrentUserOnlyDirectorySecurity();
            if (!Directory.Exists(dirPath))
            {
                Directory.CreateDirectory(dirPath, sec);
            }
            Directory.SetAccessControl(dirPath, sec);
        }

        /// <summary>User-private path for a launcher instance's recorded browser identity.</summary>
        public static string BrowserStatePath(string localAppData, string instanceKey)
        {
            return Path.Combine(localAppData, "AutoClipper", "state", "browser-" + instanceKey + ".txt");
        }

        public static string DesktopHandoffPath(string localAppData, string instanceKey)
        {
            return Path.Combine(localAppData, "AutoClipper", "state", "desktop-" + instanceKey + ".html");
        }

        /// <summary>Replace the file's DACL with one that grants only the current user.</summary>
        public static void ProtectUserFile(string path)
        {
            File.SetAccessControl(path, CurrentUserOnlySecurity());
        }

        /// <summary>
        /// Write <paramref name="text"/> (UTF-8, LF) to a current-user-only temporary file in the same
        /// folder, then swap it in, so a crash never leaves a truncated file behind.
        /// </summary>
        public static void WriteProtectedFileAtomic(string path, string text)
        {
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n");
            if (!normalized.EndsWith("\n", StringComparison.Ordinal))
            {
                normalized += "\n";
            }
            byte[] bytes = new UTF8Encoding(false).GetBytes(normalized);
            string dir = Path.GetDirectoryName(Path.GetFullPath(path));
            string temp = Path.Combine(dir, "." + Path.GetFileName(path) + "." + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                using (FileStream fs = new FileStream(
                    temp,
                    FileMode.CreateNew,
                    FileSystemRights.Write | FileSystemRights.ReadData | FileSystemRights.ReadAttributes,
                    FileShare.None,
                    4096,
                    FileOptions.None,
                    CurrentUserOnlySecurity()))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                SetupLogic.RetryLocked(delegate
                {
                    if (File.Exists(path))
                    {
                        // ReplaceFile preserves the destination's DACL, so tighten the existing
                        // file BEFORE replacing it; an interruption can never leave the new
                        // contents broadly readable.
                        ProtectUserFile(path);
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
            ProtectUserFile(path);
        }

        public static string ComputeEnvironmentStamp(string appDir, string launcherVersion)
        {
            string[] files = new string[]
            {
                Path.Combine(appDir, "version.txt"),
                Path.Combine(appDir, "pyproject.toml"),
                Path.Combine(appDir, "uv.lock"),
                Path.Combine(appDir, ".python-version")
            };

            using (SHA256 sha = SHA256.Create())
            {
                byte[] prefix = Encoding.UTF8.GetBytes("v1|" + (launcherVersion ?? "") + "|");
                sha.TransformBlock(prefix, 0, prefix.Length, null, 0);

                for (int i = 0; i < files.Length; i++)
                {
                    byte[] nameBytes = Encoding.UTF8.GetBytes(Path.GetFileName(files[i]) + ":");
                    sha.TransformBlock(nameBytes, 0, nameBytes.Length, null, 0);
                    if (File.Exists(files[i]))
                    {
                        byte[] content = File.ReadAllBytes(files[i]);
                        sha.TransformBlock(content, 0, content.Length, null, 0);
                    }
                }
                sha.TransformFinalBlock(new byte[0], 0, 0);
                StringBuilder sb = new StringBuilder(sha.Hash.Length * 2);
                for (int i = 0; i < sha.Hash.Length; i++)
                {
                    sb.Append(sha.Hash[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return sb.ToString();
            }
        }

        public static string FormatStamp(string hash, string extras)
        {
            return "stamp=" + hash + "\nextras=" + extras + "\n";
        }

        /// <summary>Parse a stamp file; an older single-line stamp has unknown extras.</summary>
        public static EnvironmentStamp ParseStamp(string text)
        {
            EnvironmentStamp stamp = new EnvironmentStamp();
            stamp.Hash = string.Empty;
            stamp.Extras = "unknown";
            if (string.IsNullOrEmpty(text))
            {
                return stamp;
            }
            string[] lines = text.Replace("\r", string.Empty).Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i].Trim();
                if (line.StartsWith("stamp=", StringComparison.Ordinal))
                {
                    stamp.Hash = line.Substring(6).Trim();
                }
                else if (line.StartsWith("extras=", StringComparison.Ordinal))
                {
                    stamp.Extras = line.Substring(7).Trim();
                }
                else if (i == 0 && line.Length == 64 && line.IndexOf('=') < 0)
                {
                    stamp.Hash = line;
                }
            }
            return stamp;
        }

        /// <summary>
        /// True when <paramref name="path"/> is a junction or symlink (or its attributes can't be
        /// read, which is treated the same way). A missing path is not redirected.
        /// </summary>
        public static bool IsRedirected(string path)
        {
            try
            {
                // GetAttributes reads the link itself, not its target.
                return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
            }
            catch (FileNotFoundException)
            {
                return false;
            }
            catch (DirectoryNotFoundException)
            {
                return false;
            }
            catch (Exception)
            {
                return true;
            }
        }

        /// <summary>
        /// The install folder itself (".") or the first managed path that is, or passes through, a
        /// junction or symlink; null when none does.
        /// </summary>
        public static string FindRedirectedPath(string installDir)
        {
            if (IsRedirected(installDir.TrimEnd('\\', '/')))
            {
                return ".";
            }
            foreach (string relative in ManagedPaths)
            {
                if (IsRedirected(Path.Combine(installDir, relative)))
                {
                    return relative;
                }
            }
            return null;
        }

        /// <summary>
        /// Whether setup or repair may change the install folder: it carries Setup's marker and no
        /// managed path goes through a junction or symlink. Returns the plain message to show, or
        /// null when it's safe; <paramref name="detail"/> says why for the log.
        /// </summary>
        public static string CheckInstallFolder(string installDir, out string detail)
        {
            string redirected = FindRedirectedPath(installDir);
            if (redirected != null)
            {
                detail = (redirected == "." ? "the install folder" : redirected) + " is a junction or symlink";
                return RedirectedInstallFolderMessage;
            }
            if (!File.Exists(Path.Combine(installDir, InstallMarkerName)))
            {
                detail = "no " + InstallMarkerName;
                return UnmarkedInstallFolderMessage;
            }
            detail = null;
            return null;
        }

        public static string StampPath(string installDir)
        {
            return Path.Combine(installDir, ".venv", ".autoclipper-stamp");
        }

        /// <summary>
        /// Whether setup can be skipped: the stamp matches this payload and the venv still has its
        /// scripts and the base interpreter it points at. Running that interpreter is the caller's
        /// last check.
        /// </summary>
        public static EnvironmentState CheckEnvironment(
            string installDir,
            string appDir,
            string launcherVersion,
            out EnvironmentStamp stamp)
        {
            stamp = null;
            string venvDir = Path.Combine(installDir, ".venv");
            string stampPath = StampPath(installDir);
            if (!File.Exists(stampPath))
            {
                return EnvironmentState.Missing;
            }
            try
            {
                stamp = ParseStamp(File.ReadAllText(stampPath, Encoding.UTF8));
                string expected = ComputeEnvironmentStamp(appDir, launcherVersion);
                if (!string.Equals(stamp.Hash, expected, StringComparison.Ordinal))
                {
                    return EnvironmentState.Stale;
                }
                if (!string.Equals(stamp.Extras, ExtrasCaptions, StringComparison.Ordinal)
                    && !string.Equals(stamp.Extras, ExtrasNone, StringComparison.Ordinal))
                {
                    return EnvironmentState.Stale;
                }
            }
            catch
            {
                return EnvironmentState.Stale;
            }
            if (!File.Exists(Path.Combine(venvDir, "Scripts", "autoclipper.exe"))
                || !File.Exists(Path.Combine(venvDir, "Scripts", "python.exe")))
            {
                return EnvironmentState.Stale;
            }
            string home = ReadVenvHome(Path.Combine(venvDir, "pyvenv.cfg"));
            if (string.IsNullOrEmpty(home) || !File.Exists(Path.Combine(home, "python.exe")))
            {
                return EnvironmentState.Stale;
            }
            return EnvironmentState.Ready;
        }

        /// <summary>The <c>home</c> folder in a venv's pyvenv.cfg (the base interpreter's folder).</summary>
        public static string ReadVenvHome(string pyvenvCfg)
        {
            if (!File.Exists(pyvenvCfg))
            {
                return null;
            }
            foreach (string line in File.ReadAllLines(pyvenvCfg, Encoding.UTF8))
            {
                int eq = line.IndexOf('=');
                if (eq > 0 && string.Equals(line.Substring(0, eq).Trim(), "home", StringComparison.OrdinalIgnoreCase))
                {
                    return line.Substring(eq + 1).Trim();
                }
            }
            return null;
        }

        /// <summary>The package download size the build recorded in setup-size.txt, or a default.</summary>
        public static long ReadPackageDownloadBytes(string appDir)
        {
            return ReadSetupSize(appDir, "download_bytes", DefaultPackageDownloadBytes);
        }

        /// <summary>What the optional captions packages add to the download, or a default.</summary>
        public static long ReadCaptionsDownloadBytes(string appDir)
        {
            return ReadSetupSize(appDir, "captions_download_bytes", DefaultCaptionsDownloadBytes);
        }

        private static long ReadSetupSize(string appDir, string key, long fallback)
        {
            try
            {
                string path = Path.Combine(appDir, "setup-size.txt");
                if (File.Exists(path))
                {
                    string prefix = key + "=";
                    foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
                    {
                        string trimmed = line.Trim();
                        long value;
                        if (trimmed.StartsWith(prefix, StringComparison.Ordinal)
                            && long.TryParse(trimmed.Substring(prefix.Length), NumberStyles.None, CultureInfo.InvariantCulture, out value)
                            && value > 0)
                        {
                            return value;
                        }
                    }
                }
            }
            catch
            {
                // A missing or unreadable file only makes the estimate rougher.
            }
            return fallback;
        }

        /// <summary>Which point of setup a line of uv output marks.</summary>
        public static UvLineKind ClassifyUvLine(string line)
        {
            if (string.IsNullOrEmpty(line))
            {
                return UvLineKind.Other;
            }
            if (DownloadedPackagesRegex.IsMatch(line))
            {
                return UvLineKind.PackagesDownloaded;
            }
            if (InstalledPackagesRegex.IsMatch(line))
            {
                return UvLineKind.PackagesInstalled;
            }
            return UvLineKind.Other;
        }

        /// <summary>Downloaded bytes estimated from how much a folder uv unpacks into has grown.</summary>
        public static long EstimateDownloadedBytes(long unpackedGrowthBytes)
        {
            return (long)(Math.Max(0, unpackedGrowthBytes) / UnpackedBytesPerDownloadedByte);
        }

        /// <summary>The setup bar's percentage while downloading the components: 8% to 70% by bytes.</summary>
        public static int DownloadPercent(long doneBytes, long totalBytes)
        {
            return ComponentsPhase.DownloadPercent(doneBytes, totalBytes);
        }

        /// <summary>The one line under the setup heading while downloading the components, in MB.</summary>
        public static string FormatDownloadStatus(long doneBytes, long totalBytes)
        {
            return ComponentsPhase.DownloadStatus(doneBytes, totalBytes);
        }

        /// <summary>
        /// App-mode browsers to try, in order: Edge (ships with Windows; per-machine or per-user),
        /// then Chrome, then Chromium. Only paths that exist are returned, each once.
        /// </summary>
        public static List<string> FindAppModeBrowsers(string explicitBrowserPath, BrowserEnvironment env)
        {
            List<string> found = new List<string>();
            if (!string.IsNullOrEmpty(explicitBrowserPath))
            {
                if (env.FileExists(explicitBrowserPath))
                {
                    found.Add(explicitBrowserPath);
                }
                return found;
            }

            List<string> candidates = new List<string>();
            AddAll(candidates, env.RegistryAppPaths("msedge.exe"));
            AddUnder(candidates, env.ProgramFilesX86, @"Microsoft\Edge\Application\msedge.exe");
            AddUnder(candidates, env.ProgramFiles, @"Microsoft\Edge\Application\msedge.exe");
            AddUnder(candidates, env.LocalAppData, @"Microsoft\Edge\Application\msedge.exe");
            AddAll(candidates, env.RegistryAppPaths("chrome.exe"));
            AddUnder(candidates, env.ProgramFiles, @"Google\Chrome\Application\chrome.exe");
            AddUnder(candidates, env.ProgramFilesX86, @"Google\Chrome\Application\chrome.exe");
            AddUnder(candidates, env.LocalAppData, @"Google\Chrome\Application\chrome.exe");
            AddUnder(candidates, env.LocalAppData, @"Chromium\Application\chrome.exe");

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string path in candidates)
            {
                if (!string.IsNullOrEmpty(path) && seen.Add(path) && env.FileExists(path))
                {
                    found.Add(path);
                }
            }
            return found;
        }

        private static void AddAll(List<string> target, string[] paths)
        {
            if (paths != null)
            {
                target.AddRange(paths);
            }
        }

        private static void AddUnder(List<string> target, string root, string relative)
        {
            if (!string.IsNullOrEmpty(root))
            {
                target.Add(Path.Combine(root, relative));
            }
        }

        /// <summary>The App Paths registry entries for <paramref name="exeName"/> (current user first).</summary>
        public static string[] ReadRegistryAppPaths(string exeName)
        {
            List<string> paths = new List<string>();
            string subKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName;
            RegistryKey[] hives = new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine };
            for (int i = 0; i < hives.Length; i++)
            {
                try
                {
                    using (RegistryKey key = hives[i].OpenSubKey(subKey))
                    {
                        if (key != null)
                        {
                            string val = key.GetValue(null) as string;
                            if (val != null)
                            {
                                string path = val.Trim().Trim('"');
                                if (path.Length > 0)
                                {
                                    paths.Add(path);
                                }
                            }
                        }
                    }
                }
                catch
                {
                    // Ignore inaccessible registry hives.
                }
            }
            return paths.ToArray();
        }

        public static string BuildBackendServeArguments(
            int apiPort,
            bool mock,
            string configsDir,
            string instanceId)
        {
            return string.Format(
                CultureInfo.InvariantCulture,
                "serve --host 127.0.0.1 --port {0} --jobs {1} --lexicon {2} --ranking-rules {3} --channels {4} "
                    + "--allowed-hosts 127.0.0.1:{0},localhost:{0} --instance-id {5} --desktop",
                apiPort,
                mock ? "mock" : "pipeline",
                QuoteArg(Path.Combine(configsDir, "lexicon.yaml")),
                QuoteArg(Path.Combine(configsDir, "ranking.yaml")),
                QuoteArg(Path.Combine(configsDir, "channels.yaml")),
                instanceId);
        }

        /// <summary>Set to <c>browser</c> to skip AutoClipper's own window (for testing the fallback).</summary>
        public const string WindowSettingVariable = "AUTOCLIPPER_WINDOW";

        /// <summary>
        /// For automated tests only: windows open off-screen, without a taskbar button and
        /// without taking focus, and <see cref="AppRunningMutexName"/> isn't held.
        /// </summary>
        public const string QuietVariable = "AUTOCLIPPER_LAUNCHER_QUIET";

        /// <summary>Held while AutoClipper is open; AutoClipper.iss names it as <c>AppMutex</c>.</summary>
        public const string AppRunningMutexName = @"Local\AutoClipper-Running";

        /// <summary>Whether <paramref name="value"/> is <c>1</c> or <c>true</c> (trimmed, case-insensitive).</summary>
        public static bool QuietUi(string value)
        {
            string text = (value ?? string.Empty).Trim();
            return text == "1" || string.Equals(text, "true", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// For automated tests only: windows open off-screen, without a taskbar button and
        /// without taking focus.
        /// </summary>
        public static bool Quiet
        {
            get { return QuietUi(Environment.GetEnvironmentVariable(QuietVariable)); }
        }

        /// <summary>The WebView2 user data folder (and saved window position) inside the data folder.</summary>
        public const string AppWindowFolderName = "app-window";

        public const string AppWindowPlacementFileName = "placement.txt";

        /// <summary>
        /// In the app window's folder once the first setup's welcome was seen or skipped, holding
        /// <see cref="SetupLogic.IntroSeen"/> or <see cref="SetupLogic.IntroSkipped"/>.
        /// </summary>
        public const string IntroFileName = "intro.txt";

        /// <summary>In the app window's folder until its window has shown the app once.</summary>
        public const string NeverOpenedFileName = "never-opened";

        /// <summary>
        /// Whether to try AutoClipper's own WebView2 window first. <c>AUTOCLIPPER_WINDOW=browser</c>
        /// keeps the app-mode browser window; <c>--browser</c> only picks that fallback browser.
        /// </summary>
        public static bool PreferAppWindow(string windowSetting)
        {
            return !string.Equals((windowSetting ?? string.Empty).Trim(), "browser", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Until the app window has shown the app once: copy the browser window's saved page data
        /// (<c>Default\Local Storage</c>: trims, exports, layout) into the WebView2 profile
        /// (<c>EBWebView\Default\Local Storage</c>), so switching windows keeps it. A WebView2
        /// that failed to start leaves an empty profile behind and the browser is used instead, so
        /// a profile alone doesn't count as opened (<see cref="AppWindowOpened"/>). The copy goes
        /// to a temporary folder first, so a half-finished copy is never used.
        /// </summary>
        public static bool CopyBrowserStorageOnce(string browserProfileDir, string appWindowDir)
        {
            string source = Path.Combine(browserProfileDir, "Default", "Local Storage");
            string webViewProfile = Path.Combine(appWindowDir, "EBWebView");
            string neverOpened = Path.Combine(appWindowDir, NeverOpenedFileName);
            if (Directory.Exists(appWindowDir) && !Directory.Exists(webViewProfile))
            {
                File.WriteAllText(neverOpened, string.Empty);
            }
            if ((Directory.Exists(webViewProfile) && !File.Exists(neverOpened)) || !Directory.Exists(source))
            {
                return false;
            }
            string targetParent = Path.Combine(webViewProfile, "Default");
            string staging = webViewProfile + ".copy-" + Guid.NewGuid().ToString("N");
            try
            {
                string stagingStorage = Path.Combine(staging, "Default", "Local Storage");
                CopyDirectory(source, stagingStorage);
                SetupLogic.DeleteFolder(webViewProfile);
                // Antivirus may still be reading the files just copied.
                SetupLogic.RetryLocked(delegate { Directory.Move(staging, webViewProfile); });
                return Directory.Exists(Path.Combine(targetParent, "Local Storage"));
            }
            finally
            {
                if (Directory.Exists(staging))
                {
                    try { Directory.Delete(staging, true); } catch { }
                }
            }
        }

        /// <summary>
        /// Whether AutoClipper has shown the app on this PC before, in either window. Call it before
        /// the app window's folder is prepared for this launch.
        /// </summary>
        public static bool HasOpenedBefore(string browserProfileDir, string appWindowDir)
        {
            return Directory.Exists(Path.Combine(browserProfileDir, "Default"))
                || (Directory.Exists(Path.Combine(appWindowDir, "EBWebView"))
                    && !File.Exists(Path.Combine(appWindowDir, NeverOpenedFileName)));
        }

        /// <summary>
        /// How the setup page's welcome ended, for an app that hasn't shown yet and would greet
        /// again; null once it has.
        /// </summary>
        public static string IntroToTell(string appWindowDir)
        {
            return File.Exists(Path.Combine(appWindowDir, NeverOpenedFileName))
                ? SetupLogic.ReadIntro(Path.Combine(appWindowDir, IntroFileName))
                : null;
        }

        /// <summary>The app window showed the app: from now on its own page data counts.</summary>
        public static void AppWindowOpened(string appWindowDir)
        {
            SetupLogic.RetryLocked(delegate { File.Delete(Path.Combine(appWindowDir, NeverOpenedFileName)); });
        }

        private static void CopyDirectory(string source, string target)
        {
            Directory.CreateDirectory(target);
            foreach (string file in Directory.GetFiles(source))
            {
                // LOCK belongs to whichever browser has the folder open; the copy needs its own.
                if (string.Equals(Path.GetFileName(file), "LOCK", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                File.Copy(file, Path.Combine(target, Path.GetFileName(file)), false);
            }
            foreach (string dir in Directory.GetDirectories(source))
            {
                if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }
                CopyDirectory(dir, Path.Combine(target, Path.GetFileName(dir)));
            }
        }

        public static string BuildAppModeArguments(string webUrl, string profileDir)
        {
            // --force-dark-mode keeps the browser-drawn title bar dark even when Windows uses
            // light mode, so it never shows as a light strip above the app's dark top bar.
            return string.Format(
                CultureInfo.InvariantCulture,
                "--app={0} --user-data-dir={1} --no-first-run --no-default-browser-check --disable-background-mode --disable-extensions --force-dark-mode --window-size=1360,860",
                QuoteArg(webUrl),
                QuoteArg(profileDir));
        }

        public static string NormalizePathSafe(string path)
        {
            if (string.IsNullOrEmpty(path))
            {
                return string.Empty;
            }
            try
            {
                return Path.GetFullPath(path.Trim().Trim('"')).TrimEnd('\\', '/');
            }
            catch
            {
                return path.Trim().Trim('"').TrimEnd('\\', '/');
            }
        }

        public static string FormatBrowserRecord(BrowserProcessRecord record)
        {
            return string.Format(
                CultureInfo.InvariantCulture,
                "pid={0}\nstartTicks={1}\nexe={2}\nsession={3}\nprofile={4}\n",
                record.Pid,
                record.StartTicks,
                record.ExePath ?? string.Empty,
                record.SessionId,
                record.ProfileDir ?? string.Empty);
        }

        public static BrowserProcessRecord ParseBrowserRecord(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return null;
            }
            BrowserProcessRecord record = new BrowserProcessRecord();
            record.SessionId = -1;
            string[] lines = text.Replace("\r", string.Empty).Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i].Trim();
                int eq = line.IndexOf('=');
                if (eq <= 0)
                {
                    continue;
                }
                string key = line.Substring(0, eq).Trim();
                string val = line.Substring(eq + 1).Trim();
                if (key == "pid")
                {
                    int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out record.Pid);
                }
                else if (key == "startTicks")
                {
                    long.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out record.StartTicks);
                }
                else if (key == "exe")
                {
                    record.ExePath = val;
                }
                else if (key == "session")
                {
                    int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out record.SessionId);
                }
                else if (key == "profile")
                {
                    record.ProfileDir = val;
                }
            }
            if (record.Pid <= 0 || record.StartTicks <= 0 || string.IsNullOrEmpty(record.ExePath) || record.SessionId < 0)
            {
                return null;
            }
            return record;
        }

        /// <summary>Split a Windows process command line into argv tokens using CommandLineToArgvW rules.</summary>
        public static List<string> SplitWindowsCommandLine(string commandLine)
        {
            List<string> args = new List<string>();
            if (string.IsNullOrEmpty(commandLine))
            {
                return args;
            }
            int i = 0;
            int n = commandLine.Length;
            while (i < n)
            {
                while (i < n && (commandLine[i] == ' ' || commandLine[i] == '\t'))
                {
                    i++;
                }
                if (i >= n)
                {
                    break;
                }
                StringBuilder current = new StringBuilder();
                bool inQuotes = false;
                bool isProgramName = args.Count == 0;
                while (i < n)
                {
                    char c = commandLine[i];
                    if (isProgramName)
                    {
                        if (c == '"')
                        {
                            inQuotes = !inQuotes;
                            i++;
                        }
                        else if (!inQuotes && (c == ' ' || c == '\t'))
                        {
                            break;
                        }
                        else
                        {
                            current.Append(c);
                            i++;
                        }
                    }
                    else
                    {
                        if (c == '\\')
                        {
                            int slashes = 0;
                            while (i < n && commandLine[i] == '\\')
                            {
                                slashes++;
                                i++;
                            }
                            if (i < n && commandLine[i] == '"')
                            {
                                current.Append('\\', slashes / 2);
                                if ((slashes % 2) == 1)
                                {
                                    current.Append('"');
                                }
                                else
                                {
                                    inQuotes = !inQuotes;
                                }
                                i++;
                            }
                            else
                            {
                                current.Append('\\', slashes);
                            }
                        }
                        else if (c == '"')
                        {
                            if (inQuotes && i + 1 < n && commandLine[i + 1] == '"')
                            {
                                current.Append('"');
                                i += 2;
                            }
                            else
                            {
                                inQuotes = !inQuotes;
                                i++;
                            }
                        }
                        else if (!inQuotes && (c == ' ' || c == '\t'))
                        {
                            break;
                        }
                        else
                        {
                            current.Append(c);
                            i++;
                        }
                    }
                }
                args.Add(current.ToString());
            }
            return args;
        }

        /// <summary>
        /// Parse a WMI DMTF timestamp (<c>YYYYMMDDHHMMSS.ffffff+OOO</c> or <c>-OOO</c>, where
        /// <c>OOO</c> is the UTC offset in minutes) into an exact UTC Win32 FILETIME, preserving
        /// the recorded timezone offset on non-UTC machines.
        /// </summary>
        public static bool TryParseWmiCreationDateToFileTimeUtc(string dmtf, out long fileTimeUtc)
        {
            fileTimeUtc = 0;
            if (string.IsNullOrEmpty(dmtf) || dmtf.Length < 25)
            {
                return false;
            }
            int year;
            int month;
            int day;
            int hour;
            int minute;
            int second;
            int microseconds;
            int offsetMinutes;
            char sign = dmtf[21];
            if ((sign != '+' && sign != '-') || dmtf[14] != '.')
            {
                return false;
            }
            if (!int.TryParse(dmtf.Substring(0, 4), NumberStyles.None, CultureInfo.InvariantCulture, out year)
                || !int.TryParse(dmtf.Substring(4, 2), NumberStyles.None, CultureInfo.InvariantCulture, out month)
                || !int.TryParse(dmtf.Substring(6, 2), NumberStyles.None, CultureInfo.InvariantCulture, out day)
                || !int.TryParse(dmtf.Substring(8, 2), NumberStyles.None, CultureInfo.InvariantCulture, out hour)
                || !int.TryParse(dmtf.Substring(10, 2), NumberStyles.None, CultureInfo.InvariantCulture, out minute)
                || !int.TryParse(dmtf.Substring(12, 2), NumberStyles.None, CultureInfo.InvariantCulture, out second)
                || !int.TryParse(dmtf.Substring(15, 6), NumberStyles.None, CultureInfo.InvariantCulture, out microseconds)
                || !int.TryParse(dmtf.Substring(22, 3), NumberStyles.None, CultureInfo.InvariantCulture, out offsetMinutes))
            {
                return false;
            }
            if (sign == '-')
            {
                offsetMinutes = -offsetMinutes;
            }
            try
            {
                DateTimeOffset dto = new DateTimeOffset(
                    year, month, day, hour, minute, second, TimeSpan.FromMinutes(offsetMinutes));
                dto = dto.AddTicks(microseconds * 10L);
                fileTimeUtc = dto.ToFileTime();
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsAsciiLetter(char c)
        {
            return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
        }

        /// <summary>
        /// True only for a fully qualified Windows drive path (<c>C:\...</c> / <c>C:/...</c>) or
        /// standard UNC share path (<c>\\server\share...</c>). Rejects relative, drive-relative
        /// (<c>C:foo</c>), current-drive-relative (<c>\foo</c>), and malformed paths without throwing.
        /// </summary>
        public static bool IsFullyQualifiedWindowsPath(string path)
        {
            if (string.IsNullOrEmpty(path))
            {
                return false;
            }
            // Drive-qualified: e.g. C:\foo or C:/foo
            if (path.Length >= 3 && IsAsciiLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/'))
            {
                return true;
            }
            // Standard UNC: \\server\share (reject \\?\ device paths, \\.\, or missing share)
            if (path.Length >= 5 && path[0] == '\\' && path[1] == '\\'
                && path[2] != '\\' && path[2] != '/' && path[2] != '?' && path[2] != '.')
            {
                int sep = path.IndexOfAny(new char[] { '\\', '/' }, 3);
                return sep > 2 && sep + 1 < path.Length && path[sep + 1] != '\\' && path[sep + 1] != '/';
            }
            return false;
        }

        private static bool TryMatchUserDataDirSwitch(
            string arg,
            out bool isExactDoubleDashEquals,
            out string inlineValue)
        {
            isExactDoubleDashEquals = false;
            inlineValue = null;
            if (string.IsNullOrEmpty(arg))
            {
                return false;
            }
            string body = null;
            bool isDoubleDash = false;
            if (arg.StartsWith("--", StringComparison.Ordinal))
            {
                isDoubleDash = true;
                body = arg.Substring(2);
            }
            else if (arg[0] == '-' || arg[0] == '/')
            {
                body = arg.Substring(1);
            }
            if (body == null)
            {
                return false;
            }
            if (body.StartsWith("user-data-dir=", StringComparison.OrdinalIgnoreCase))
            {
                inlineValue = body.Substring("user-data-dir=".Length);
                // Chrome's Windows startup parser (install_util.cc) only recognizes exact lowercase
                // `--user-data-dir=`; any other spelling makes the effective profile ambiguous.
                isExactDoubleDashEquals = isDoubleDash && body.StartsWith("user-data-dir=", StringComparison.Ordinal);
                return true;
            }
            if (string.Equals(body, "user-data-dir", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            return false;
        }

        /// <summary>
        /// Extract Chromium's effective <c>--user-data-dir=&lt;dir&gt;</c> value from a parsed
        /// command line: stops switch parsing at <c>--</c>, accepts only the exact
        /// <c>--user-data-dir=</c> spelling the launcher emits with a fully qualified drive or UNC
        /// path, and returns null (never throwing) whenever another spelling (<c>-user-data-dir</c>,
        /// <c>/user-data-dir</c>, etc.), conflicting duplicates, or a relative/malformed value makes
        /// the effective profile ambiguous.
        /// </summary>
        public static string ExtractEffectiveUserDataDir(string commandLine)
        {
            if (string.IsNullOrEmpty(commandLine))
            {
                return null;
            }
            List<string> argv = SplitWindowsCommandLine(commandLine);
            string resolved = null;
            for (int i = 1; i < argv.Count; i++)
            {
                string arg = argv[i];
                if (string.Equals(arg, "--", StringComparison.Ordinal))
                {
                    break;
                }
                bool isExactDoubleDashEquals;
                string inlineValue;
                if (!TryMatchUserDataDirSwitch(arg, out isExactDoubleDashEquals, out inlineValue))
                {
                    continue;
                }
                if (!isExactDoubleDashEquals || string.IsNullOrEmpty(inlineValue))
                {
                    return null;
                }
                string normalized;
                try
                {
                    string trimmed = inlineValue.Trim();
                    if (!IsFullyQualifiedWindowsPath(trimmed))
                    {
                        return null;
                    }
                    normalized = Path.GetFullPath(trimmed).TrimEnd('\\', '/');
                }
                catch
                {
                    return null;
                }
                if (resolved != null && !string.Equals(resolved, normalized, StringComparison.OrdinalIgnoreCase))
                {
                    // Conflicting duplicate switches: effective profile cannot be established.
                    return null;
                }
                resolved = normalized;
            }
            return resolved;
        }

        /// <summary>
        /// Whether a parsed process command line unambiguously sets AutoClipper's profile folder
        /// via the exact <c>--user-data-dir=</c> switch before <c>--</c>.
        /// </summary>
        public static bool CommandLineUsesProfile(string commandLine, string profileDir)
        {
            if (string.IsNullOrEmpty(commandLine) || string.IsNullOrEmpty(profileDir))
            {
                return false;
            }
            string expected;
            try
            {
                string trimmedProfile = profileDir.Trim();
                if (!IsFullyQualifiedWindowsPath(trimmedProfile))
                {
                    return false;
                }
                expected = Path.GetFullPath(trimmedProfile).TrimEnd('\\', '/');
            }
            catch
            {
                return false;
            }
            string effective = ExtractEffectiveUserDataDir(commandLine);
            if (string.IsNullOrEmpty(effective))
            {
                return false;
            }
            return string.Equals(effective, expected, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>Whether a parsed Chromium command line carries a <c>--type=...</c> child process flag.</summary>
        public static bool CommandLineIsBrowserHelper(string commandLine)
        {
            List<string> argv = SplitWindowsCommandLine(commandLine);
            for (int i = 1; i < argv.Count; i++)
            {
                if (string.Equals(argv[i], "--", StringComparison.Ordinal))
                {
                    break;
                }
                if (argv[i].StartsWith("--type=", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(argv[i], "--type", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        internal static ProcessStartInfo BuildBrowserHandoffStartInfo(string browserExe, string handoffPath)
        {
            string handoffUrl = new Uri(handoffPath, UriKind.Absolute).AbsoluteUri;
            return new ProcessStartInfo(browserExe, QuoteArg(handoffUrl)) { UseShellExecute = false };
        }

        /// <summary>
        /// Variables a user's Python installation (Anaconda, another venv, a source checkout) may
        /// set that would point AutoClipper's bundled Python or uv at the wrong libraries.
        /// </summary>
        public static readonly string[] UserPythonEnvironmentVariables =
        {
            "PYTHONPATH",
            "PYTHONHOME",
            "PYTHONSTARTUP",
            "PYTHONSAFEPATH",
            "VIRTUAL_ENV",
            "CONDA_PREFIX",
        };

        /// <summary>
        /// Whether an inherited variable is dropped from the launcher's Python and uv children.
        /// Every UV_* setting is dropped too: the launcher passes the uv settings it needs itself.
        /// </summary>
        public static bool IsUserPythonEnvironmentVariable(string name)
        {
            if (string.IsNullOrEmpty(name))
            {
                return false;
            }
            if (name.StartsWith("UV_", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            for (int i = 0; i < UserPythonEnvironmentVariables.Length; i++)
            {
                if (string.Equals(name, UserPythonEnvironmentVariables[i], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        public static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg))
            {
                return "\"\"";
            }
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes)
            {
                return arg;
            }
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        /// <summary>The error window's action button: setup failures retry, server failures repair.</summary>
        public static string ErrorActionLabel(string stage)
        {
            return string.Equals(stage, "setup", StringComparison.OrdinalIgnoreCase) ? "Try again" : "Repair";
        }

        /// <summary>
        /// One plain sentence for the error window. The log stays behind the window's
        /// "Open logs" button rather than as a path on screen.
        /// </summary>
        public static string TranslateFriendlyError(string stage, string detailText)
        {
            string detail = detailText ?? string.Empty;
            string lower = detail.ToLowerInvariant();
            string reason;
            bool isSetup = string.Equals(stage, "setup", StringComparison.OrdinalIgnoreCase);
            SetupFailure failure = SetupLogic.ClassifyFailure(detail);

            if (failure == SetupFailure.DiskSpace)
            {
                reason = "This PC ran out of free space. Free up some space, then open AutoClipper again.";
            }
            else if (failure == SetupFailure.Locked)
            {
                reason = "Another program, usually antivirus, is blocking AutoClipper's files. "
                    + "Restart your PC and open AutoClipper again. If that doesn't help, allow AutoClipper in your antivirus.";
            }
            else if (isSetup && failure == SetupFailure.Certificate)
            {
                reason = "This network is blocking AutoClipper's download. Use another one, such as a phone hotspot, then choose Try again.";
            }
            else if (isSetup && failure == SetupFailure.Network)
            {
                reason = "AutoClipper couldn't download its components. Check your internet connection, then choose Try again. "
                    + "If websites open in your browser, try another network, such as a phone hotspot.";
            }
            else if (isSetup)
            {
                reason = "AutoClipper couldn't finish setting up. Choose Try again. If it fails again, choose Copy details and send them to us.";
            }
            else if (string.Equals(stage, "backend", StringComparison.OrdinalIgnoreCase))
            {
                reason = lower.Contains("did not respond")
                    ? "AutoClipper's server didn't respond in time. Choose Repair to set it up again."
                    : "AutoClipper's server stopped before the app could open. Choose Repair to set it up again.";
            }
            else if (string.Equals(stage, "web", StringComparison.OrdinalIgnoreCase))
            {
                reason = lower.Contains("did not respond")
                    ? "AutoClipper's window didn't load in time. Close it and open AutoClipper again."
                    : "AutoClipper's window stopped loading before it could open. Close it and open AutoClipper again.";
            }
            else if (string.Equals(stage, "ports", StringComparison.OrdinalIgnoreCase))
            {
                reason = detail.Length > 0 ? detail : "AutoClipper couldn't reserve local network ports.";
            }
            else if (string.Equals(stage, "job", StringComparison.OrdinalIgnoreCase))
            {
                reason = "Windows wouldn't let AutoClipper manage its background tasks, so it didn't start.";
            }
            else
            {
                reason = "AutoClipper ran into a problem while starting. Open it again. If it fails again, choose Copy details and send them to us.";
            }
            return reason;
        }
    }
}
