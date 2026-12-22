using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace AutoClipper.Launcher
{
    /// <summary>Why a setup step failed, as far as its error text says.</summary>
    public enum SetupFailure
    {
        Other,
        Network,
        Certificate,
        DiskSpace,
        Locked
    }

    /// <summary>A setup failure that already has its plain sentence for the error window.</summary>
    public sealed class SetupException : Exception
    {
        public readonly string Friendly;

        public SetupException(string message, string friendly)
            : base(message)
        {
            Friendly = friendly;
        }
    }

    /// <summary>
    /// What the first launch needs to cope with an ordinary PC: files antivirus holds for a
    /// moment, too little disk space, and an error the user can copy to someone who can help.
    /// </summary>
    public static class SetupLogic
    {
        /// <summary>
        /// Disk use after setup (Python, .venv and uv's cache) per downloaded byte, rounded up.
        /// </summary>
        public const double DiskBytesPerDownloadedByte = 4.0;
        /// <summary>Room setup always wants, even when everything is already downloaded.</summary>
        public const long MinimumSetupBytes = 300L * 1024 * 1024;

        // What each check of the installed components imports.
        public const string QuickCheckImports = "autoclipper, fastapi, uvicorn";
        public const string FullCheckImports = "autoclipper, fastapi, uvicorn, cv2, lightgbm, polars, pyarrow, sklearn";
        public const string CaptionsCheckImports = "autoclipper, faster_whisper";

        /// <summary>
        /// Wait before running uv or a components check once more, after the connection dropped or a
        /// file was held. uv itself already retries for half a minute or more, so a longer wait
        /// would only delay the error.
        /// </summary>
        public const int StepRetryDelayMs = 5000;
        /// <summary>
        /// uv needs about a minute and a half to give up on a network that never answers. After
        /// this long with less than <see cref="AnsweredBytes"/> downloaded, a second run would
        /// only double the wait.
        /// </summary>
        public const int SilentNetworkMs = 60000;
        public const long AnsweredBytes = 1024 * 1024;
        /// <summary>How much of a long error <b>Copy details</b> keeps: the end says what failed.</summary>
        public const int MaxErrorLength = 4000;

        // What the app's welcome screen is told about the first setup's welcome.
        public const string IntroSeen = "intro";
        public const string IntroSkipped = "skipped";

        /// <summary>How the welcome ended, from the file that remembers it; null when it didn't yet.</summary>
        public static string ReadIntro(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    string saved = File.ReadAllText(path, Encoding.UTF8).Trim();
                    return saved == IntroSkipped ? IntroSkipped : IntroSeen;
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return null;
        }

        private static readonly int[] LockRetryDelaysMs = { 100, 250, 500, 1000, 2000 };

        private static readonly Regex UserFolderRegex = new Regex(
            @"[A-Za-z]:[\\/]+Users[\\/]+[^\\/:*?""<>|\r\n]+", RegexOptions.IgnoreCase);
        private static readonly Regex SecretSettingRegex = new Regex(
            @"([\w-]*(?:secret|token|password|api[_-]?key|client_id|authorization|salt)[\w-]*[""']?\s*[=:]\s*[""']?)(?:bearer\s+)?[^\s""'&,;]+",
            RegexOptions.IgnoreCase);
        private static readonly Regex UrlLoginRegex = new Regex(@"://[^/\s@]+@");
        private static readonly Regex SecretNameRegex = new Regex(
            "SECRET|TOKEN|PASSWORD|KEY|CLIENT_ID|SALT", RegexOptions.IgnoreCase);

        // --- Files another program holds ---------------------------------------------------------

        /// <summary>
        /// Run a file or process operation, trying again for about four seconds while another
        /// program (usually antivirus scanning a new file) holds the file.
        /// </summary>
        public static void RetryLocked(Action action)
        {
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    action();
                    return;
                }
                catch (Exception ex)
                {
                    if (attempt >= LockRetryDelaysMs.Length || !IsLockError(WindowsErrorCode(ex)))
                    {
                        throw;
                    }
                }
                Thread.Sleep(LockRetryDelaysMs[attempt]);
            }
        }

        /// <summary>The Windows error number behind a file or process exception, or 0.</summary>
        public static int WindowsErrorCode(Exception ex)
        {
            Win32Exception native = ex as Win32Exception;
            if (native != null)
            {
                return native.NativeErrorCode;
            }
            return ex is IOException || ex is UnauthorizedAccessException ? ex.HResult & 0xFFFF : 0;
        }

        private static bool IsLockError(int code)
        {
            return code == 5 // access denied
                || code == 32 || code == 33 // in use, locked
                || code == 145 // folder not empty: a deleted file is still open
                || (code >= 1175 && code <= 1177) // ReplaceFile couldn't swap the files
                || code == 1224; // open in memory
        }

        /// <summary>Delete a folder AutoClipper made, if it's there.</summary>
        public static void DeleteFolder(string path)
        {
            RetryLocked(delegate
            {
                if (Directory.Exists(path))
                {
                    Directory.Delete(path, true);
                }
            });
        }

        // --- What went wrong ---------------------------------------------------------------------

        /// <summary>
        /// Whether a uv run that failed is tried once more: always when a file was held, and after
        /// a dropped connection unless the network never answered.
        /// </summary>
        public static bool WorthAnotherRun(SetupFailure failure, long elapsedMs, long mostBytes)
        {
            return failure == SetupFailure.Locked
                || (failure == SetupFailure.Network && (elapsedMs <= SilentNetworkMs || mostBytes >= AnsweredBytes));
        }

        /// <summary>An exception's text with its Windows error number, the way uv prints it.</summary>
        public static string DescribeError(Exception ex)
        {
            int code = WindowsErrorCode(ex);
            return code == 0 ? ex.Message : ex.Message + " (os error " + code.ToString(CultureInfo.InvariantCulture) + ")";
        }

        /// <summary>
        /// The kind of failure in uv's or Windows' error text. Windows translates its messages but
        /// not the error numbers, so both are checked.
        /// </summary>
        public static SetupFailure ClassifyFailure(string detailText)
        {
            string lower = (detailText ?? string.Empty).ToLowerInvariant();
            if (ContainsAny(lower, "not enough space", "no space left", "disk full", "(os error 112)", "(os error 39)"))
            {
                return SetupFailure.DiskSpace;
            }
            if (ContainsAny(lower, "access is denied", "permission denied", "being used by another process",
                "(os error 5)", "(os error 32)", "(os error 33)", "(os error 145)", "(os error 1224)"))
            {
                return SetupFailure.Locked;
            }
            if (lower.Contains("invalid peer certificate"))
            {
                return SetupFailure.Certificate;
            }
            if (ContainsAny(lower, "failed to download", "failed to fetch", "error sending request", "dns error",
                "timed out", "connection reset", "connection closed", "(os error 100", "(os error 110"))
            {
                return SetupFailure.Network;
            }
            return SetupFailure.Other;
        }

        private static bool ContainsAny(string text, params string[] parts)
        {
            foreach (string part in parts)
            {
                if (text.Contains(part))
                {
                    return true;
                }
            }
            return false;
        }

        // --- Disk space --------------------------------------------------------------------------

        /// <summary>
        /// Free space setup needs for <paramref name="downloadBytes"/> of packages and Python, less
        /// what an earlier try already left on the drive.
        /// </summary>
        public static long BytesNeeded(long downloadBytes, long alreadyOnDiskBytes)
        {
            return Math.Max(MinimumSetupBytes, (long)(downloadBytes * DiskBytesPerDownloadedByte) - alreadyOnDiskBytes);
        }

        /// <summary>The plain sentence when there isn't room for setup, or null when there is.</summary>
        public static string SpaceMessage(long neededBytes, long? freeBytes)
        {
            if (freeBytes == null || freeBytes.Value >= neededBytes)
            {
                return null;
            }
            return "AutoClipper needs about " + FormatGigabytes(neededBytes) + " of free space to set up, and this PC has "
                + FormatGigabytes(freeBytes.Value) + ". Free up some space, then choose Try again.";
        }

        public static string FormatGigabytes(long bytes)
        {
            return (bytes / (1024.0 * 1024 * 1024)).ToString("0.0", CultureInfo.InvariantCulture) + " GB";
        }

        /// <summary>Free bytes on the drive holding <paramref name="path"/>, or null when Windows won't say.</summary>
        public static long? FreeBytes(string path)
        {
            try
            {
                return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))).AvailableFreeSpace;
            }
            catch (Exception)
            {
                return null;
            }
        }

        // --- The setup page ----------------------------------------------------------------------

        /// <summary>
        /// One event for the setup page (<c>packaging/setup.html</c> lists them) as JSON, from names
        /// and their values: text, a whole number, true or false, or null.
        /// </summary>
        public static string SetupEvent(string name, params object[] fields)
        {
            StringBuilder json = new StringBuilder("{\"event\":");
            AppendJson(json, name);
            for (int i = 0; i < fields.Length; i += 2)
            {
                json.Append(',');
                AppendJson(json, fields[i]);
                json.Append(':');
                AppendJson(json, fields[i + 1]);
            }
            return json.Append('}').ToString();
        }

        private static void AppendJson(StringBuilder json, object value)
        {
            string text = value as string;
            if (text == null)
            {
                json.Append(value == null ? "null" : Convert.ToString(value, CultureInfo.InvariantCulture).ToLowerInvariant());
                return;
            }
            json.Append('"');
            foreach (char c in text)
            {
                if (c >= ' ' && c <= '~' && c != '"' && c != '\\' && c != '<')
                {
                    json.Append(c);
                }
                else
                {
                    json.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                }
            }
            json.Append('"');
        }

        // --- Copy details ------------------------------------------------------------------------

        /// <summary>
        /// What <b>Copy details</b> puts on the clipboard. <paramref name="error"/> has its private
        /// text hidden already: the cut made here could split a name so that nothing recognises it.
        /// </summary>
        public static string FormatDetails(string appVersion, string windowsVersion, string step, string error, long? freeBytes)
        {
            error = (error ?? string.Empty).Trim();
            if (error.Length > MaxErrorLength)
            {
                error = "..." + error.Substring(error.Length - MaxErrorLength);
            }
            return "AutoClipper " + appVersion + "\n"
                + "Windows " + windowsVersion + "\n"
                + "Step: " + step + "\n"
                + "Free space: " + (freeBytes == null ? "unknown" : FormatGigabytes(freeBytes.Value)) + "\n"
                + "Error: " + error;
        }

        /// <summary>The app version the build recorded, or "unknown".</summary>
        public static string ReadAppVersion(string appDir)
        {
            try
            {
                return File.ReadAllText(Path.Combine(appDir, "version.txt"), Encoding.UTF8).Trim();
            }
            catch (Exception)
            {
                return "unknown";
            }
        }

        /// <summary>
        /// Text that is safe to paste to someone else: the user's folder becomes <c>~</c>, and the
        /// keys in their settings file, tokens and proxy logins are replaced.
        /// </summary>
        public static string HidePrivateText(string text, string homeDir, string envFilePath)
        {
            string result = text ?? string.Empty;
            foreach (string value in SecretSettings(envFilePath))
            {
                result = result.Replace(value, "[hidden]");
            }
            result = UrlLoginRegex.Replace(result, "://[hidden]@");
            result = SecretSettingRegex.Replace(result, "$1[hidden]");
            if (!string.IsNullOrEmpty(homeDir))
            {
                // Matches both kinds of slash, and the doubled ones in quoted text.
                string home = string.Join(@"[\\/]+", Array.ConvertAll(homeDir.TrimEnd('\\', '/').Split('\\', '/'), Regex.Escape));
                result = Regex.Replace(result, home, "~", RegexOptions.IgnoreCase);
            }
            return UserFolderRegex.Replace(result, "~");
        }

        private static List<string> SecretSettings(string envFilePath)
        {
            List<string> values = new List<string>();
            try
            {
                foreach (string line in File.ReadAllLines(envFilePath, Encoding.UTF8))
                {
                    int eq = line.IndexOf('=');
                    string value = line.Substring(eq + 1).Trim().Trim('"', '\'');
                    if (eq > 0 && value.Length >= 6 && SecretNameRegex.IsMatch(line.Substring(0, eq)))
                    {
                        values.Add(value);
                    }
                }
            }
            catch (Exception)
            {
                // No settings file yet, or it can't be read: named keys are still hidden.
            }
            return values;
        }
    }
}
