using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace AutoClipper.Launcher
{
    public sealed class LaunchOptions
    {
        public int WebPort = 3000;
        public int ApiPort = 8000;
        public bool StrictPorts = false;
        public bool Mock = false;
        public string DataDir = null;
        public bool CustomDataDir = false;
        public string BrowserPath = null;
        public bool NoBrowser = false;
    }

    public sealed class BrowserLaunch
    {
        public readonly string ExecutablePath;
        public readonly string Arguments;
        public readonly bool IsAppMode;

        public BrowserLaunch(string executablePath, string arguments, bool isAppMode)
        {
            ExecutablePath = executablePath;
            Arguments = arguments;
            IsAppMode = isAppMode;
        }
    }

    public sealed class SetupProgressUpdate
    {
        public readonly int Percent;
        public readonly string StatusText;

        public SetupProgressUpdate(int percent, string statusText)
        {
            Percent = percent;
            StatusText = statusText;
        }
    }

    public static class LauncherLogic
    {
        public const int DefaultWebPort = 3000;
        public const int DefaultApiPort = 8000;

        private static readonly Regex ResolvedPackagesRegex =
            new Regex(@"Resolved\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex DownloadedPackagesRegex =
            new Regex(@"Downloaded\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex PreparedPackagesRegex =
            new Regex(@"Prepared\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex InstalledPackagesRegex =
            new Regex(@"Installed\s+(\d+)\s+packages?", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex DownloadingNamedRegex =
            new Regex(@"^\s*Downloading\s+([^\s(]+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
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

        public static bool IsPortAvailable(int port)
        {
            if (port < 1 || port > 65535)
            {
                return false;
            }
            try
            {
                IPEndPoint[] active = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
                for (int i = 0; i < active.Length; i++)
                {
                    if (active[i].Port == port)
                    {
                        return false;
                    }
                }
            }
            catch
            {
                // Fall back to direct bind probe if IPGlobalProperties is restricted.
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

        public static int PickAvailablePort(int preferred, int avoidPort, bool strict)
        {
            if (preferred != avoidPort && IsPortAvailable(preferred))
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
            for (int offset = 1; offset <= 30; offset++)
            {
                int candidate = preferred + offset;
                if (candidate <= 65535 && candidate != avoidPort && IsPortAvailable(candidate))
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
                    if (chosen != avoidPort)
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

        public static void EnsureUserEnvFile(string envFilePath, string templatePath)
        {
            string dir = Path.GetDirectoryName(envFilePath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }

            if (!File.Exists(envFilePath))
            {
                if (!string.IsNullOrEmpty(templatePath) && File.Exists(templatePath))
                {
                    string templateText = File.ReadAllText(templatePath, Encoding.UTF8);
                    WriteUtf8Lf(envFilePath, templateText);
                }
                else
                {
                    WriteUtf8Lf(envFilePath, "TWITCH_CLIENT_ID=\nTWITCH_CLIENT_SECRET=\nAUTOCLIPPER_CHAT_HASH_SALT=\n");
                }
            }

            string existingSalt = GetEnvValue(envFilePath, "AUTOCLIPPER_CHAT_HASH_SALT");
            if (string.IsNullOrEmpty(existingSalt))
            {
                SetEnvValue(envFilePath, "AUTOCLIPPER_CHAT_HASH_SALT", GenerateHexSalt(32));
            }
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

            WriteUtf8Lf(envFilePath, string.Join("\n", lines.ToArray()) + "\n");
        }

        private static void WriteUtf8Lf(string path, string text)
        {
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n");
            if (!normalized.EndsWith("\n", StringComparison.Ordinal))
            {
                normalized += "\n";
            }
            File.WriteAllText(path, normalized, new UTF8Encoding(false));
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

        public static bool IsEnvironmentReady(string installDir, string appDir, string launcherVersion)
        {
            string venvDir = Path.Combine(installDir, ".venv");
            string cliExe = Path.Combine(venvDir, "Scripts", "autoclipper.exe");
            string stampPath = Path.Combine(venvDir, ".autoclipper-stamp");
            if (!File.Exists(cliExe) || !File.Exists(stampPath))
            {
                return false;
            }
            try
            {
                string saved = File.ReadAllText(stampPath, Encoding.UTF8).Trim();
                string expected = ComputeEnvironmentStamp(appDir, launcherVersion);
                return string.Equals(saved, expected, StringComparison.Ordinal);
            }
            catch
            {
                return false;
            }
        }

        public static SetupProgressUpdate ParseUvOutputLine(string line, int currentPercent)
        {
            if (string.IsNullOrEmpty(line))
            {
                return null;
            }
            string trimmed = line.Trim();
            if (trimmed.Length == 0)
            {
                return null;
            }

            if (trimmed.IndexOf("Downloading cpython", StringComparison.OrdinalIgnoreCase) >= 0
                || trimmed.IndexOf("Installing Python", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return new SetupProgressUpdate(Math.Max(currentPercent, 14), "Downloading Python 3.12...");
            }
            if (trimmed.IndexOf("Using CPython", StringComparison.OrdinalIgnoreCase) >= 0
                || trimmed.IndexOf("Installed Python", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return new SetupProgressUpdate(Math.Max(currentPercent, 22), "Python 3.12 ready...");
            }
            if (trimmed.IndexOf("Creating virtual environment", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return new SetupProgressUpdate(Math.Max(currentPercent, 25), "Creating Python environment...");
            }

            Match resolved = ResolvedPackagesRegex.Match(trimmed);
            if (resolved.Success)
            {
                return new SetupProgressUpdate(
                    Math.Max(currentPercent, 30),
                    string.Format(CultureInfo.InvariantCulture, "Resolved {0} packages...", resolved.Groups[1].Value));
            }

            Match dlNamed = DownloadingNamedRegex.Match(trimmed);
            if (dlNamed.Success)
            {
                string pkg = dlNamed.Groups[1].Value;
                int nextPct = Math.Min(68, Math.Max(currentPercent + 1, 34));
                return new SetupProgressUpdate(
                    nextPct,
                    string.Format(CultureInfo.InvariantCulture, "Downloading {0}...", pkg));
            }

            Match dlCount = DownloadedPackagesRegex.Match(trimmed);
            if (dlCount.Success)
            {
                return new SetupProgressUpdate(
                    Math.Max(currentPercent, 70),
                    string.Format(CultureInfo.InvariantCulture, "Downloaded {0} packages...", dlCount.Groups[1].Value));
            }

            if (trimmed.StartsWith("Building ", StringComparison.OrdinalIgnoreCase))
            {
                return new SetupProgressUpdate(Math.Max(currentPercent, 74), "Preparing AutoClipper package...");
            }

            Match prepared = PreparedPackagesRegex.Match(trimmed);
            if (prepared.Success)
            {
                return new SetupProgressUpdate(
                    Math.Max(currentPercent, 78),
                    string.Format(CultureInfo.InvariantCulture, "Prepared {0} packages...", prepared.Groups[1].Value));
            }

            Match installed = InstalledPackagesRegex.Match(trimmed);
            if (installed.Success)
            {
                return new SetupProgressUpdate(
                    Math.Max(currentPercent, 85),
                    string.Format(CultureInfo.InvariantCulture, "Installed {0} packages.", installed.Groups[1].Value));
            }

            return null;
        }

        public static string FindAppModeBrowser(string explicitBrowserPath)
        {
            if (!string.IsNullOrEmpty(explicitBrowserPath))
            {
                return File.Exists(explicitBrowserPath) ? explicitBrowserPath : null;
            }

            string[] candidates = BuildBrowserCandidates();
            for (int i = 0; i < candidates.Length; i++)
            {
                string path = candidates[i];
                if (!string.IsNullOrEmpty(path) && File.Exists(path))
                {
                    return path;
                }
            }
            return null;
        }

        private static string[] BuildBrowserCandidates()
        {
            List<string> paths = new List<string>();
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            // Prefer Microsoft Edge (ships with Windows), then fall back to Google Chrome app mode.
            AddRegistryAppPath(paths, "msedge.exe");
            if (!string.IsNullOrEmpty(pf86)) paths.Add(Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"));
            if (!string.IsNullOrEmpty(pf)) paths.Add(Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"));
            if (!string.IsNullOrEmpty(local)) paths.Add(Path.Combine(local, @"Microsoft\Edge\Application\msedge.exe"));

            AddRegistryAppPath(paths, "chrome.exe");
            if (!string.IsNullOrEmpty(pf)) paths.Add(Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"));
            if (!string.IsNullOrEmpty(pf86)) paths.Add(Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"));
            if (!string.IsNullOrEmpty(local)) paths.Add(Path.Combine(local, @"Google\Chrome\Application\chrome.exe"));

            return paths.ToArray();
        }

        private static void AddRegistryAppPath(List<string> paths, string exeName)
        {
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
                            object val = key.GetValue(null);
                            if (val is string)
                            {
                                string path = ((string)val).Trim().Trim('"');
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
        }

        public static BrowserLaunch BuildBrowserLaunch(string webUrl, string profileDir, string explicitBrowserPath)
        {
            string browserExe = FindAppModeBrowser(explicitBrowserPath);
            if (!string.IsNullOrEmpty(browserExe))
            {
                string args = string.Format(
                    CultureInfo.InvariantCulture,
                    "--app={0} --user-data-dir={1} --no-first-run --no-default-browser-check --disable-background-mode --disable-extensions --window-size=1360,860",
                    QuoteArg(webUrl),
                    QuoteArg(profileDir));
                return new BrowserLaunch(browserExe, args, true);
            }
            return new BrowserLaunch(webUrl, string.Empty, false);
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

        public static string TranslateFriendlyError(string stage, string detailText, string logPath)
        {
            string detail = detailText ?? string.Empty;
            string lower = detail.ToLowerInvariant();
            string reason;

            if (lower.Contains("failed to download")
                || lower.Contains("dns error")
                || lower.Contains("name resolution")
                || lower.Contains("timed out")
                || lower.Contains("connection refused")
                || lower.Contains("network is unreachable")
                || lower.Contains("no such host"))
            {
                reason = "AutoClipper couldn't download its Python components. Check your internet connection and try opening AutoClipper again.";
            }
            else if (lower.Contains("not enough space")
                || lower.Contains("no space left")
                || lower.Contains("disk full"))
            {
                reason = "There isn't enough free disk space to finish setting up AutoClipper. Free up some space and try again.";
            }
            else if (lower.Contains("access is denied") || lower.Contains("permission denied"))
            {
                reason = "Windows blocked AutoClipper from writing its setup files. Check that antivirus software isn't blocking the folder and try again.";
            }
            else if (string.Equals(stage, "setup", StringComparison.OrdinalIgnoreCase))
            {
                reason = "AutoClipper couldn't finish setting up its Python environment. Check your internet connection and try again.";
            }
            else if (string.Equals(stage, "backend", StringComparison.OrdinalIgnoreCase))
            {
                reason = "AutoClipper's local backend server stopped before the app could open.";
            }
            else if (string.Equals(stage, "web", StringComparison.OrdinalIgnoreCase))
            {
                reason = "AutoClipper's local web server stopped before the app could open.";
            }
            else if (string.Equals(stage, "ports", StringComparison.OrdinalIgnoreCase))
            {
                reason = detail.Length > 0 ? detail : "AutoClipper couldn't reserve local network ports.";
            }
            else
            {
                reason = "AutoClipper ran into a problem while starting.";
            }

            if (!string.IsNullOrEmpty(logPath))
            {
                return reason + "\n\nLog file:\n" + logPath;
            }
            return reason;
        }
    }
}
