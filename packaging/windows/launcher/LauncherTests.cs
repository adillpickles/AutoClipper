using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Management;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    public static class LauncherTests
    {
        private static int _passed = 0;
        private static int _failed = 0;

        // What this program does when a test starts it as another process.
        private const string StartAnotherAndWait = "--start-another-and-wait";
        private const string JustWait = "--just-wait";

        [STAThread]
        public static int Main(string[] args)
        {
            if (args.Length > 0)
            {
                if (args[0] == StartAnotherAndWait)
                {
                    ProcessStartInfo another = new ProcessStartInfo(Application.ExecutablePath, JustWait);
                    another.UseShellExecute = false;
                    another.CreateNoWindow = true;
                    using (Process process = Process.Start(another))
                    {
                        Console.WriteLine("GC_PID=" + process.Id);
                    }
                }
                Thread.Sleep(60000);
                return 0;
            }

            Run("ParseArguments defaults", TestParseArgumentsDefaults);
            Run("ParseArguments overrides", TestParseArgumentsOverrides);
            Run("ParseArguments rejects invalid", TestParseArgumentsInvalid);
            Run("QuietUi recognizes only 1 and true", TestQuietUi);
            Run("ComputeInstanceKey normalization", TestComputeInstanceKey);
            Run("PickAvailablePort skips busy and avoided ports", TestPickAvailablePort);
            Run("IsBindConflict recognizes server bind failures", TestIsBindConflict);
            Run("EnsureUserEnvFile protects ACL and replaces atomically", TestEnsureUserEnvFile);
            Run("Desktop launch writes only one-use tickets into the protected handoff", TestDesktopHandoff);
            Run("Fallback browser opens the handoff as a file URL", TestFallbackBrowserHandoff);
            Run("CheckEnvironment validates stamp extras lock and base interpreter", TestEnvironmentStamp);
            Run("Setup keeps Python local and reports download bytes", TestSetupProgress);
            Run("Install folder check refuses unmarked folders and junctions", TestInstallFolderCheck);
            Run("FindAppModeBrowsers checks registry Program Files and per-user installs", TestFindAppModeBrowsers);
            Run("CommandLineUsesProfile parses effective profile and stops at --", TestCommandLineUsesProfile);
            Run("WMI CreationDate converts non-UTC offsets to exact UTC FILETIME", TestWmiCreationDateUtcConversion);
            Run("Browser cleanup verifies handle identity, private state, and live profile", TestBrowserCleanupIdentityAndDecoys);
            Run("QuoteArg handles spaces and quotes", TestQuoteArg);
            Run("Python and uv children drop the user's Python environment", TestPythonEnvironmentIsolation);
            Run("BuildBackendServeArguments emits serve flags", TestBuildBackendServeArguments);
            Run("TranslateFriendlyError covers every stage and hides traces", TestTranslateFriendlyError);
            Run("ClassifyFailure reads uv's and Windows' errors", TestClassifyFailure);
            Run("RetryLocked waits for a held file and gives up on other errors", TestRetryLocked);
            Run("Setup asks for enough disk space", TestSetupSpace);
            Run("Copy details hides the user's folder, keys and logins", TestDetails);
            Run("InstancePipe restricts ACL scopes name and bounds reads", TestInstancePipe);
            Run("ChildProcessJob kills child and real grandchild on close", TestJobKillsGrandchild);
            Run("ChildProcessJob aborts suspended child on assignment failure", TestJobAssignmentFailure);
            Run("Window tracking survives minimize and restore until destroyed", TestWindowTrackingMinimizeAndClose);
            Run("App window is preferred unless AUTOCLIPPER_WINDOW=browser", TestPreferAppWindow);
            Run("Window buttons take three words, from the app's own address", TestWindowWords);
            Run("The page comes back once for processes that end together", TestPageRecovery);
            Run("The page stops coming back when it keeps failing", TestPageRecoveryLimit);
            Run("The maximize picture is noted for a page that starts over", TestMaximizedScript);
            Run("Top edge resizes, with a corner at each end", TestTopEdgeHit);
            Run("App window keeps AutoClipper's pages and sends web links outside", TestAppWindowNavigation);
            Run("App window title falls back to AutoClipper", TestAppWindowTitle);
            Run("App window placement round-trips and stays on a screen", TestAppWindowPlacement);
            Run("Browser page data is copied into the app window once", TestCopyBrowserStorageOnce);
            Run("Page data is kept while antivirus reads the copy", TestCopyBrowserStorageHeld);
            Run("A failed uv run is tried again unless the network never answered", TestWorthAnotherRun);
            Run("App window thread is per-monitor DPI aware and the launcher's windows aren't", TestAppWindowDpiScope);
            Run("Setup page events are safe JSON", TestSetupEvent);
            Run("Only a PC that never showed the app gets the welcome", TestHasOpenedBefore);
            Run("DevTools stay off unless AUTOCLIPPER_WINDOW=devtools", TestDevToolsAllowed);

            Console.WriteLine(string.Format("LauncherTests: {0} passed, {1} failed", _passed, _failed));
            return _failed == 0 ? 0 : 1;
        }

        private static void Run(string name, Action test)
        {
            try
            {
                test();
                _passed++;
                Console.WriteLine("PASS " + name);
            }
            catch (Exception ex)
            {
                _failed++;
                Console.Error.WriteLine("FAIL " + name + ": " + ex.Message);
            }
        }

        private static void Assert(bool condition, string message)
        {
            if (!condition)
            {
                throw new Exception(message);
            }
        }

        private static void AssertThrows<TException>(Action action, string message) where TException : Exception
        {
            try
            {
                action();
            }
            catch (TException)
            {
                return;
            }
            throw new Exception("Expected exception not thrown: " + message);
        }

        private static void TestParseArgumentsDefaults()
        {
            LaunchOptions opts = LauncherLogic.ParseArguments(new string[0], @"C:\Users\Test\AppData\Local", null);
            Assert(opts.WebPort == 47300, "default web port 47300");
            Assert(opts.ApiPort == 47301, "default api port 47301");
            Assert(!opts.Mock, "default pipeline mode");
            Assert(!opts.Repair, "default repair false");
            Assert(!opts.CustomDataDir, "default data dir is not custom");
            Assert(opts.DataDir.EndsWith(@"AutoClipper", StringComparison.OrdinalIgnoreCase), "default data dir path");
        }

        private static void TestParseArgumentsOverrides()
        {
            string[] args = new string[]
            {
                "--web-port", "3810",
                "--api-port=3811",
                "--data-dir", @"C:\Temp\CustomData",
                "--browser", @"C:\Browsers\edge.exe",
                "--mock",
                "--strict-ports",
                "--no-browser",
                "--repair"
            };
            LaunchOptions opts = LauncherLogic.ParseArguments(args, @"C:\Users\Test\AppData\Local", null);
            Assert(opts.WebPort == 3810, "web port override");
            Assert(opts.ApiPort == 3811, "api port override");
            Assert(opts.Mock, "mock flag");
            Assert(opts.StrictPorts, "strict ports flag");
            Assert(opts.NoBrowser, "no-browser flag");
            Assert(opts.Repair, "repair flag");
            Assert(opts.CustomDataDir, "custom data dir");
            Assert(string.Equals(opts.DataDir, @"C:\Temp\CustomData", StringComparison.OrdinalIgnoreCase), "data dir value");
            Assert(string.Equals(opts.BrowserPath, @"C:\Browsers\edge.exe", StringComparison.OrdinalIgnoreCase), "browser value");
        }

        private static void TestQuietUi()
        {
            Assert(LauncherLogic.QuietUi("1"), "1 is quiet");
            Assert(LauncherLogic.QuietUi("true"), "true is quiet");
            Assert(LauncherLogic.QuietUi(" TRUE "), "trimmed case-insensitive true is quiet");
            Assert(!LauncherLogic.QuietUi(null), "null is not quiet");
            Assert(!LauncherLogic.QuietUi(""), "empty is not quiet");
            Assert(!LauncherLogic.QuietUi("0"), "0 is not quiet");
            Assert(!LauncherLogic.QuietUi("false"), "false is not quiet");
            Assert(!LauncherLogic.QuietUi("yes"), "yes is not quiet");
        }

        private static void TestParseArgumentsInvalid()
        {
            AssertThrows<ArgumentException>(delegate
            {
                LauncherLogic.ParseArguments(new string[] { "--web-port", "3810", "--api-port", "3810" }, @"C:\Local", null);
            }, "same ports");
            AssertThrows<ArgumentException>(delegate
            {
                LauncherLogic.ParseArguments(new string[] { "--web-port", "70000" }, @"C:\Local", null);
            }, "out of range port");
            AssertThrows<ArgumentException>(delegate
            {
                LauncherLogic.ParseArguments(new string[] { "--unknown-flag" }, @"C:\Local", null);
            }, "unknown flag");
        }

        private static void TestComputeInstanceKey()
        {
            string a = LauncherLogic.ComputeInstanceKey(@"C:\Users\Alice\AppData\Local\AutoClipper\");
            string b = LauncherLogic.ComputeInstanceKey(@"c:\users\alice\appdata\local\autoclipper");
            string c = LauncherLogic.ComputeInstanceKey(@"C:\Users\Bob\AppData\Local\AutoClipper");
            Assert(a == b, "case and trailing slash normalized");
            Assert(a != c, "distinct folders get distinct keys");
            Assert(a.Length == 16, "16 hex chars");
        }

        private static void TestPickAvailablePort()
        {
            TcpListener blocker = new TcpListener(IPAddress.Loopback, 0);
            blocker.Start();
            try
            {
                int busyPort = ((IPEndPoint)blocker.LocalEndpoint).Port;
                Assert(!LauncherLogic.IsPortAvailable(busyPort), "busy port reported unavailable");
                Assert(LauncherLogic.IsPortListening(busyPort) == true, "listening port reported listening");
                HashSet<int> avoid = new HashSet<int>();
                int fallback = LauncherLogic.PickAvailablePort(busyPort, avoid, false);
                Assert(fallback != busyPort && fallback > 0, "picked free fallback port");

                avoid.Add(fallback);
                int secondFallback = LauncherLogic.PickAvailablePort(busyPort, avoid, false);
                Assert(secondFallback != busyPort && secondFallback != fallback, "avoid set skips previously tried port");

                AssertThrows<InvalidOperationException>(delegate
                {
                    LauncherLogic.PickAvailablePort(busyPort, new HashSet<int>(), true);
                }, "strict mode throws when port is busy");
            }
            finally
            {
                blocker.Stop();
            }
            Assert(LauncherLogic.IsPortListening(((IPEndPoint)blocker.LocalEndpoint).Port) == false, "closed port reported not listening");
        }

        private static void TestIsBindConflict()
        {
            Assert(LauncherLogic.IsBindConflict("ERROR: [Errno 10048] error while attempting to bind on address ('127.0.0.1', 47301)"), "uvicorn bind error");
            Assert(LauncherLogic.IsBindConflict("Error: listen EADDRINUSE: address already in use 127.0.0.1:47300"), "node EADDRINUSE");
            Assert(LauncherLogic.IsBindConflict("Only one usage of each socket address is normally permitted"), "winsock message");
            Assert(!LauncherLogic.IsBindConflict("ImportError: No module named fastapi"), "non-bind error is false");
            Assert(!LauncherLogic.IsBindConflict(string.Empty), "empty log is false");
        }

        private static void TestEnsureUserEnvFile()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-launcher-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                string template = LauncherLogic.DesktopEnvTemplate;
                string envFile = Path.Combine(dir, ".env");

                LauncherLogic.EnsureUserEnvFile(envFile, template);
                string salt1 = LauncherLogic.GetEnvValue(envFile, "AUTOCLIPPER_CHAT_HASH_SALT");
                Assert(salt1.Length == 64, "created 64-char hex salt");
                string created = File.ReadAllText(envFile, Encoding.UTF8);
                Assert(created.Contains("TWITCH_CLIENT_ID=\n") && created.Contains("TWITCH_CLIENT_SECRET=\n"), "short template has both keys");
                Assert(created.Length < 600, "desktop .env stays short");
                Assert(!created.Contains("uv run") && !created.Contains("commit"), "no developer instructions");
                AssertOnlyCurrentUserAcl(envFile);

                // Loosen ACL manually, then verify EnsureUserEnvFile tightens it back and preserves values.
                FileSecurity loose = File.GetAccessControl(envFile);
                loose.SetAccessRuleProtection(false, true);
                loose.AddAccessRule(new FileSystemAccessRule(
                    new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                    FileSystemRights.Read,
                    AccessControlType.Allow));
                File.SetAccessControl(envFile, loose);

                LauncherLogic.SetEnvValue(envFile, "TWITCH_CLIENT_ID", "my-client-id");
                LauncherLogic.EnsureUserEnvFile(envFile, template);
                string salt2 = LauncherLogic.GetEnvValue(envFile, "AUTOCLIPPER_CHAT_HASH_SALT");
                string clientId = LauncherLogic.GetEnvValue(envFile, "TWITCH_CLIENT_ID");
                Assert(salt1 == salt2, "existing salt preserved");
                Assert(clientId == "my-client-id", "existing client id preserved");
                AssertOnlyCurrentUserAcl(envFile);

                // No leftover temp files in the directory.
                string[] leftovers = Directory.GetFiles(dir, "*.tmp");
                Assert(leftovers.Length == 0, "no temp files left behind");

                byte[] raw = File.ReadAllBytes(envFile);
                Assert(!(raw.Length >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF), "no UTF-8 BOM");

                // Starting from a pre-existing .env with inherited access: replacing it tightens
                // the destination ACL before File.Replace so inherited ACEs never carry over.
                string inheritedEnv = Path.Combine(dir, "inherited.env");
                File.WriteAllText(
                    inheritedEnv,
                    "TWITCH_CLIENT_ID=keep-me\nAUTOCLIPPER_CHAT_HASH_SALT=\n",
                    new UTF8Encoding(false));
                FileSecurity before = File.GetAccessControl(inheritedEnv);
                Assert(!before.AreAccessRulesProtected, "pre-existing file starts with inherited ACL");
                LauncherLogic.EnsureUserEnvFile(inheritedEnv, template);
                AssertOnlyCurrentUserAcl(inheritedEnv);
                Assert(LauncherLogic.GetEnvValue(inheritedEnv, "TWITCH_CLIENT_ID") == "keep-me", "preserved key from inherited .env");
                Assert(LauncherLogic.GetEnvValue(inheritedEnv, "AUTOCLIPPER_CHAT_HASH_SALT").Length == 64, "added salt to inherited .env");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void AssertOnlyCurrentUserAcl(string filePath)
        {
            FileSecurity sec = File.GetAccessControl(filePath);
            Assert(sec.AreAccessRulesProtected, "inheritance disabled on file");
            AuthorizationRuleCollection rules = sec.GetAccessRules(true, true, typeof(SecurityIdentifier));
            SecurityIdentifier currentUser;
            using (WindowsIdentity id = WindowsIdentity.GetCurrent())
            {
                currentUser = id.User;
            }
            Assert(rules.Count == 1, "exactly one ACE on file, got " + rules.Count);
            FileSystemAccessRule rule = (FileSystemAccessRule)rules[0];
            Assert(rule.IdentityReference.Equals(currentUser), "ACE belongs to current user");
            Assert(rule.AccessControlType == AccessControlType.Allow, "ACE is Allow");
        }

        private static void TestDesktopHandoff()
        {
            string dir = Path.Combine(Path.GetTempPath(), "AutoClipperSession-" + Guid.NewGuid().ToString("N"));
            string path = LauncherLogic.DesktopHandoffPath(dir, "test");
            const string web = "http://127.0.0.1:47300";
            const string api = "http://127.0.0.1:47301";
            DesktopLaunchSession session = new DesktopLaunchSession(api, web, path);
            try
            {
                Assert(session.Token != new DesktopLaunchSession(api, web, path).Token, "server attempts get separate keys");
                Assert(session.WriteHandoff() == path, "browser receives only the file path");
                AssertOnlyCurrentUserAcl(path);
                string html = File.ReadAllText(path);
                Assert(html.Contains(api + "/desktop-session"), "handoff posts to the selected API");
                Assert(html.Contains("value=\"" + web + "\""), "handoff opens only the selected web app");
                Assert(!html.Contains(session.Token), "the long-lived token is absent from the handoff");
                Match match = Regex.Match(html, "name=\"ticket\" value=\"([0-9]{10}\\.[a-f0-9]{32})\\.([a-f0-9]{64})\"");
                Assert(match.Success, "handoff contains an expiring signed ticket");
                Assert(DesktopLaunchSession.Sign(session.Token, "bootstrap:" + match.Groups[1].Value) == match.Groups[2].Value,
                    "ticket signature matches the launch key");
                session.WriteHandoff();
                Assert(!File.ReadAllText(path).Contains(match.Value), "opening again issues a new ticket");
                session.DeleteHandoff();
                Assert(!File.Exists(path), "handoff is removed when the launcher exits");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestFallbackBrowserHandoff()
        {
            const string browser = @"C:\Program Files\Browser\browser.exe";
            const string handoff = @"C:\Users\Name With # and %20\session.html";
            ProcessStartInfo start = LauncherLogic.BuildBrowserHandoffStartInfo(browser, handoff);
            Assert(start.FileName == browser, "launches the browser executable");
            Assert(!start.UseShellExecute, "bypasses the .html file association");
            Assert(start.Arguments == "file:///C:/Users/Name%20With%20%23%20and%20%2520/session.html",
                "passes only the escaped file URL");
        }

        private static void TestEnvironmentStamp()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-stamp-test-" + Guid.NewGuid().ToString("N"));
            string appDir = Path.Combine(dir, "app");
            string venvDir = Path.Combine(dir, ".venv");
            string venvScripts = Path.Combine(venvDir, "Scripts");
            string basePythonDir = Path.Combine(dir, "runtime", "python");
            Directory.CreateDirectory(appDir);
            Directory.CreateDirectory(venvScripts);
            Directory.CreateDirectory(basePythonDir);
            try
            {
                File.WriteAllText(Path.Combine(appDir, "version.txt"), "0.1.0\n");
                File.WriteAllText(Path.Combine(appDir, "pyproject.toml"), "name='autoclipper'\n");
                File.WriteAllText(Path.Combine(appDir, "uv.lock"), "version=1\n");
                File.WriteAllText(Path.Combine(appDir, ".python-version"), "3.12\n");

                EnvironmentStamp parsed;
                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Missing,
                    "missing without stamp");

                File.WriteAllText(Path.Combine(venvScripts, "autoclipper.exe"), "stub");
                File.WriteAllText(Path.Combine(venvScripts, "python.exe"), "stub");
                File.WriteAllText(Path.Combine(basePythonDir, "python.exe"), "stub");
                File.WriteAllText(Path.Combine(venvDir, "pyvenv.cfg"), "home = " + basePythonDir + "\n");

                string hash1 = LauncherLogic.ComputeEnvironmentStamp(appDir, "2");
                File.WriteAllText(
                    LauncherLogic.StampPath(dir),
                    LauncherLogic.FormatStamp(hash1, LauncherLogic.ExtrasCaptions));

                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Ready,
                    "ready with matching stamp, extras, and base interpreter");
                Assert(parsed != null && parsed.Extras == LauncherLogic.ExtrasCaptions, "records captions extras");

                // Degraded stamp (without captions) is parsed and distinct from full setup.
                File.WriteAllText(
                    LauncherLogic.StampPath(dir),
                    LauncherLogic.FormatStamp(hash1, LauncherLogic.ExtrasNone));
                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Ready,
                    "ready with extras=none");
                Assert(parsed != null && parsed.Extras == LauncherLogic.ExtrasNone, "records none extras");

                // Legacy single-line stamp (unknown extras) triggers stale re-check.
                File.WriteAllText(LauncherLogic.StampPath(dir), hash1 + "\n");
                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Stale,
                    "legacy stamp without extras is stale");

                // Restoring valid stamp, then removing base python invalidates venv.
                File.WriteAllText(
                    LauncherLogic.StampPath(dir),
                    LauncherLogic.FormatStamp(hash1, LauncherLogic.ExtrasCaptions));
                File.Delete(Path.Combine(basePythonDir, "python.exe"));
                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Stale,
                    "missing base python makes venv stale");
                File.WriteAllText(Path.Combine(basePythonDir, "python.exe"), "stub");

                // Changing uv.lock invalidates the stamp so upgrades re-sync automatically.
                File.WriteAllText(Path.Combine(appDir, "uv.lock"), "version=2\n");
                Assert(LauncherLogic.CheckEnvironment(dir, appDir, "2", out parsed) == EnvironmentState.Stale,
                    "lock change invalidates stamp");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestSetupProgress()
        {
            // Python never lands outside the install folder (no PATH shim, no registry entry).
            Assert(LauncherLogic.UvPythonInstallArguments.Contains("--no-bin"), "python install skips the bin shim");
            Assert(LauncherLogic.UvPythonInstallArguments.Contains("--no-registry"), "python install skips the registry");
            Assert(LauncherLogic.UvPythonInstallArguments.StartsWith("python install 3.12 ", StringComparison.Ordinal), "python 3.12");

            Assert(LauncherLogic.ClassifyUvLine("Prepared 58 packages in 19.05s") == UvLineKind.PackagesDownloaded, "prepared ends downloads");
            Assert(LauncherLogic.ClassifyUvLine("Installed 58 packages in 1.25s") == UvLineKind.PackagesInstalled, "installed packages");
            Assert(LauncherLogic.ClassifyUvLine("Installed Python 3.12.15 in 3.49s") == UvLineKind.Other, "python install is not packages");
            Assert(LauncherLogic.ClassifyUvLine("   Building autoclipper @ file:///C:/x") == UvLineKind.Other, "build line ignored");
            Assert(LauncherLogic.ClassifyUvLine("Downloading pyarrow (27.2MiB)") == UvLineKind.Other, "named download ignored");

            long total = 276L * 1024 * 1024;
            Assert(LauncherLogic.DownloadPercent(0, total) == LauncherLogic.DownloadStartPercent, "starts at 8%");
            Assert(LauncherLogic.DownloadPercent(total / 2, total) == 39, "halfway is 39%");
            Assert(LauncherLogic.DownloadPercent(total, total) == LauncherLogic.DownloadEndPercent, "ends at 70%");
            Assert(LauncherLogic.DownloadPercent(total * 2, total) == LauncherLogic.DownloadEndPercent, "never past 70%");

            // The captions retry has its own stretch after the components, so it only moves forward.
            SetupPhase main = LauncherLogic.ComponentsPhase;
            SetupPhase captions = LauncherLogic.CaptionsPhase;
            Assert(main.StartPercent < main.EndPercent && main.EndPercent < main.PreparedPercent
                && main.PreparedPercent < main.InstalledPercent, "components phase rises");
            Assert(captions.StartPercent >= main.InstalledPercent, "captions start where the components end");
            Assert(captions.EndPercent < captions.PreparedPercent && captions.PreparedPercent <= captions.InstalledPercent
                && captions.InstalledPercent < 87, "captions finish before the environment check (87%)");
            long captionsTotal = 70L * 1024 * 1024;
            Assert(captions.DownloadStatus(35L * 1024 * 1024, captionsTotal) == "Downloading captions: 35 of 70 MB", "captions MB line");
            Assert(captions.DownloadPercent(0, captionsTotal) == captions.StartPercent, "captions start");
            Assert(captions.DownloadPercent(captionsTotal, captionsTotal) == captions.EndPercent, "captions end");

            Assert(LauncherLogic.FormatDownloadStatus(120L * 1024 * 1024, total)
                == "Downloading AutoClipper: 120 of 276 MB", "plain MB line");
            Assert(LauncherLogic.FormatDownloadStatus(total * 3, total).EndsWith("276 of 276 MB", StringComparison.Ordinal), "clamped to total");
            Assert(LauncherLogic.EstimateDownloadedBytes(300L * 1024 * 1024) == 100L * 1024 * 1024, "unpacked bytes / 3");
            Assert(LauncherLogic.EstimateDownloadedBytes(-5) == 0, "no negative growth");

            string dir = Path.Combine(Path.GetTempPath(), "ac-size-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                Assert(LauncherLogic.ReadPackageDownloadBytes(dir) == LauncherLogic.DefaultPackageDownloadBytes, "default without file");
                Assert(LauncherLogic.ReadCaptionsDownloadBytes(dir) == LauncherLogic.DefaultCaptionsDownloadBytes, "captions default");
                File.WriteAllText(Path.Combine(dir, "setup-size.txt"), "download_bytes=267006963\ncaptions_download_bytes=73486001\n");
                Assert(LauncherLogic.ReadPackageDownloadBytes(dir) == 267006963L, "reads recorded size");
                Assert(LauncherLogic.ReadCaptionsDownloadBytes(dir) == 73486001L, "reads recorded captions size");
                File.WriteAllText(Path.Combine(dir, "setup-size.txt"), "download_bytes=-4\n");
                Assert(LauncherLogic.ReadPackageDownloadBytes(dir) == LauncherLogic.DefaultPackageDownloadBytes, "rejects bad size");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestFindAppModeBrowsers()
        {
            string stockEdge = @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
            string userEdge = @"C:\Users\Alice\AppData\Local\Microsoft\Edge\Application\msedge.exe";
            string regChrome = @"D:\Custom\chrome.exe";
            string stockChrome = @"C:\Program Files\Google\Chrome\Application\chrome.exe";

            HashSet<string> existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                stockEdge,
                userEdge,
                regChrome,
                stockChrome
            };

            BrowserEnvironment env = new BrowserEnvironment();
            env.ProgramFilesX86 = @"C:\Program Files (x86)";
            env.ProgramFiles = @"C:\Program Files";
            env.LocalAppData = @"C:\Users\Alice\AppData\Local";
            env.RegistryAppPaths = delegate(string exeName)
            {
                if (exeName == "msedge.exe") return new string[] { stockEdge };
                if (exeName == "chrome.exe") return new string[] { regChrome };
                return new string[0];
            };
            env.FileExists = delegate(string path) { return existing.Contains(path); };

            List<string> found = LauncherLogic.FindAppModeBrowsers(null, env);
            Assert(found.Count == 4, "expected 4 deduplicated browsers, got " + found.Count);
            Assert(found[0] == stockEdge, "stock Edge (x86) first");
            Assert(found[1] == userEdge, "per-user Edge second");
            Assert(found[2] == regChrome, "registry Chrome third");
            Assert(found[3] == stockChrome, "Program Files Chrome fourth");

            // Explicit existing path returns only that path; missing explicit returns empty list.
            List<string> explicitFound = LauncherLogic.FindAppModeBrowsers(regChrome, env);
            Assert(explicitFound.Count == 1 && explicitFound[0] == regChrome, "explicit browser");
            List<string> explicitMissing = LauncherLogic.FindAppModeBrowsers(@"C:\NoSuch\browser.exe", env);
            Assert(explicitMissing.Count == 0, "missing explicit browser yields empty list");

            string args = LauncherLogic.BuildAppModeArguments(
                "http://127.0.0.1:47300",
                @"C:\Users\Test User\AppData\Local\AutoClipper\edge-profile");
            Assert(args.Contains("--app=http://127.0.0.1:47300"), "app flag");
            Assert(args.Contains("--force-dark-mode"), "dark browser title bar");
            Assert(args.Contains("--user-data-dir=\"C:\\Users\\Test User\\AppData\\Local\\AutoClipper\\edge-profile\""), "quoted profile dir");
        }

        private static void TestCommandLineUsesProfile()
        {
            string profile = @"C:\Users\Test User\AppData\Local\AutoClipper\edge-profile";
            string other = @"C:\Users\Test User\AppData\Local\Other\profile";
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    "\"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --app=http://127.0.0.1:47300 --user-data-dir=\"" + profile + "\" --no-first-run",
                    profile),
                "quoted value matches");
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe \"--user-data-dir=" + profile + "\" --type=renderer",
                    profile),
                "whole-quoted arg matches");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir \"" + profile + "\" --no-first-run",
                    profile),
                "space-separated flag without '=' is not a Chromium profile switch");
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    "msedge.exe --user-data-dir=C:\\Temp\\ac-profile\\ --no-first-run",
                    @"c:\temp\ac-profile"),
                "unquoted case-insensitive path with trailing slash matches");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=C:\\Temp\\other-profile",
                    profile),
                "different profile does not match");
            // Conflicting duplicate switches: effective profile cannot be established -> never match.
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" --user-data-dir=\"" + other + "\"",
                    profile),
                "conflicting duplicate switches (app then other) must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + other + "\" --user-data-dir=\"" + profile + "\"",
                    profile),
                "conflicting duplicate switches (other then app) must not match");
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" --user-data-dir=\"" + profile.ToUpperInvariant() + "\"",
                    profile),
                "identical duplicate switches match unambiguously");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" --user-data-dir=",
                    profile),
                "empty later switch makes profile unresolvable");
            // Positional arguments after -- must never count as switches.
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + other + "\" -- --user-data-dir=\"" + profile + "\"",
                    profile),
                "positional arg after -- must not override switch");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe -- --user-data-dir=\"" + profile + "\"",
                    profile),
                "positional arg after -- with no prior switch must not match");
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" -- https://example.com",
                    profile),
                "switch before -- still matches");
            // Non-canonical switch spellings (-user-data-dir, /user-data-dir, uppercase) are rejected
            // alone and make the effective profile ambiguous when paired with --user-data-dir=.
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe -user-data-dir=\"" + profile + "\"",
                    profile),
                "single-dash -user-data-dir= must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe /user-data-dir=\"" + profile + "\"",
                    profile),
                "slash /user-data-dir= must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --USER-DATA-DIR=\"" + profile + "\"",
                    profile),
                "uppercase --USER-DATA-DIR= must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" -user-data-dir=\"" + other + "\"",
                    profile),
                "single-dash alias alongside --user-data-dir= makes profile ambiguous");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" /user-data-dir=\"" + other + "\"",
                    profile),
                "slash alias alongside --user-data-dir= makes profile ambiguous");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=\"" + profile + "\" -user-data-dir=\"" + profile + "\"",
                    profile),
                "single-dash alias with same value still treated as ambiguous");
            // Only fully qualified drive (C:\...) or UNC (\\server\share) paths are accepted;
            // drive-relative, root-relative, relative, and malformed values must return false without throwing.
            Assert(LauncherLogic.IsFullyQualifiedWindowsPath(@"C:\Users\Alice\edge-profile"), "drive path qualified");
            Assert(LauncherLogic.IsFullyQualifiedWindowsPath(@"\\server\share\edge-profile"), "UNC path qualified");
            Assert(!LauncherLogic.IsFullyQualifiedWindowsPath(@"C:edge-profile"), "drive-relative path rejected");
            Assert(!LauncherLogic.IsFullyQualifiedWindowsPath(@"\edge-profile"), "current-drive-relative path rejected");
            Assert(!LauncherLogic.IsFullyQualifiedWindowsPath(@"\\?\C:\edge-profile"), "device path rejected");
            Assert(
                LauncherLogic.CommandLineUsesProfile(
                    @"chrome.exe --user-data-dir=\\server\share\edge-profile",
                    @"\\server\share\edge-profile"),
                "UNC profile path matches");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=edge-profile",
                    profile),
                "relative profile path must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --user-data-dir=C:edge-profile",
                    profile),
                "drive-relative profile path must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    @"chrome.exe --user-data-dir=\edge-profile",
                    profile),
                "current-drive-relative profile path must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    @"chrome.exe --user-data-dir=C:\bad<>|path",
                    profile),
                "malformed profile path must return false without throwing");
            // Decoys with the flag embedded inside another argument must NEVER match.
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "powershell.exe -NoProfile -Command \"Write-Output '--user-data-dir=" + profile + "'\"",
                    profile),
                "flag inside script argument must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "chrome.exe --app=\"http://127.0.0.1:47300/?q=--user-data-dir=" + profile + "\"",
                    profile),
                "flag inside --app URL must not match");
            Assert(
                !LauncherLogic.CommandLineUsesProfile(
                    "other.exe --note=--user-data-dir=" + profile,
                    profile),
                "flag as value of another option must not match");
        }

        private static void TestWmiCreationDateUtcConversion()
        {
            long estTicks;
            Assert(LauncherLogic.TryParseWmiCreationDateToFileTimeUtc("20261205143012.345678-300", out estTicks), "parse EST offset");
            long expectedEstUtc = new DateTimeOffset(2026, 12, 5, 19, 30, 12, TimeSpan.Zero).AddTicks(3456780L).ToFileTime();
            Assert(estTicks == expectedEstUtc, "EST (-300 min) converts to exact UTC FILETIME");

            long istTicks;
            Assert(LauncherLogic.TryParseWmiCreationDateToFileTimeUtc("20261205143012.000000+330", out istTicks), "parse IST offset");
            long expectedIstUtc = new DateTimeOffset(2026, 12, 5, 9, 0, 12, TimeSpan.Zero).ToFileTime();
            Assert(istTicks == expectedIstUtc, "IST (+330 min) converts to exact UTC FILETIME");

            long utcTicks;
            Assert(LauncherLogic.TryParseWmiCreationDateToFileTimeUtc("20261205193012.000000+000", out utcTicks), "parse UTC offset");
            Assert(utcTicks == new DateTimeOffset(2026, 12, 5, 19, 30, 12, TimeSpan.Zero).ToFileTime(), "UTC (+000) exact match");

            long bad;
            Assert(!LauncherLogic.TryParseWmiCreationDateToFileTimeUtc("not-a-timestamp", out bad), "reject malformed DMTF");

            // Compare the live current process's WMI CreationDate against GetProcessTimes on this machine's timezone.
            int selfPid = Process.GetCurrentProcess().Id;
            string wmiRaw = null;
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT CreationDate FROM Win32_Process WHERE ProcessId = " + selfPid))
            using (ManagementObjectCollection results = searcher.Get())
            {
                foreach (ManagementBaseObject item in results)
                {
                    using (item)
                    {
                        wmiRaw = item["CreationDate"] as string;
                        break;
                    }
                }
            }
            Assert(!string.IsNullOrEmpty(wmiRaw), "read own WMI CreationDate");
            long wmiUtc;
            Assert(LauncherLogic.TryParseWmiCreationDateToFileTimeUtc(wmiRaw, out wmiUtc), "parse own WMI CreationDate");
            long handleUtc;
            string selfExe;
            Assert(NativeMethods.TryGetProcessIdentity(Process.GetCurrentProcess().Handle, out handleUtc, out selfExe), "read own handle times");
            long diffTicks = Math.Abs(wmiUtc - handleUtc);
            Assert(diffTicks < TimeSpan.TicksPerSecond,
                "WMI UTC FILETIME must match GetProcessTimes within 1s on non-UTC hosts, diff=" + diffTicks);
        }

        private static void TestBrowserCleanupIdentityAndDecoys()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-browser-cleanup-" + Guid.NewGuid().ToString("N"));
            string profileDir = Path.Combine(dir, "edge-profile");
            string otherProfileDir = Path.Combine(dir, "other-profile");
            string fakeLocalAppData = Path.Combine(dir, "localappdata");
            string statePath = LauncherLogic.BrowserStatePath(fakeLocalAppData, "abcdef0123456789");
            Directory.CreateDirectory(profileDir);
            Directory.CreateDirectory(otherProfileDir);

            // Private state directory gets a current-user-only protected DACL.
            string stateDir = Path.GetDirectoryName(statePath);
            LauncherLogic.EnsureProtectedDirectory(stateDir);
            DirectorySecurity dirSec = Directory.GetAccessControl(stateDir);
            Assert(dirSec.AreAccessRulesProtected, "state directory disables ACL inheritance");
            AuthorizationRuleCollection dirRules = dirSec.GetAccessRules(true, true, typeof(SecurityIdentifier));
            SecurityIdentifier currentUser;
            using (WindowsIdentity id = WindowsIdentity.GetCurrent())
            {
                currentUser = id.User;
            }
            Assert(dirRules.Count == 1 && dirRules[0].IdentityReference.Equals(currentUser), "state directory grants only current user");

            // Round-trip BrowserProcessRecord formatting and parsing.
            BrowserProcessRecord sample = new BrowserProcessRecord();
            sample.Pid = 4242;
            sample.StartTicks = 133800000000000000L;
            sample.ExePath = @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
            sample.SessionId = 1;
            sample.ProfileDir = profileDir;
            BrowserProcessRecord parsed = LauncherLogic.ParseBrowserRecord(LauncherLogic.FormatBrowserRecord(sample));
            Assert(parsed != null && parsed.Pid == 4242 && parsed.StartTicks == sample.StartTicks
                && parsed.ExePath == sample.ExePath && parsed.SessionId == 1, "browser record round-trip");

            string powershell = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                @"WindowsPowerShell\v1.0\powershell.exe");
            Assert(File.Exists(powershell), "powershell available for decoy test");

            ChildProcess decoy = ChildProcess.Start(
                "decoy",
                powershell,
                "-NoProfile -NonInteractive -Command " + LauncherLogic.QuoteArg(
                    "Write-Output '--user-data-dir=" + profileDir + "'; Start-Sleep -Seconds 30"),
                null,
                null,
                null,
                null);
            try
            {
                long decoyStart;
                string decoyExe;
                int decoySession;
                Assert(decoy.TryGetIdentity(out decoyStart, out decoyExe, out decoySession), "read decoy identity");

                // 1. Tampered record pointing to decoy PID with mismatched exe must spare decoy.
                BrowserProcessRecord wrongExe = new BrowserProcessRecord();
                wrongExe.Pid = decoy.Id;
                wrongExe.StartTicks = decoyStart;
                wrongExe.ExePath = @"C:\Fake\msedge.exe";
                wrongExe.SessionId = decoySession;
                wrongExe.ProfileDir = profileDir;
                LauncherLogic.WriteProtectedFileAtomic(statePath, LauncherLogic.FormatBrowserRecord(wrongExe));

                List<string> logs = new List<string>();
                BrowserSession.EndStaleProfileBrowsers(
                    profileDir, statePath, new string[] { @"C:\Fake\msedge.exe" }, delegate(string m) { logs.Add(m); });
                Assert(!decoy.HasExited, "decoy with profile inside another arg and mismatched exe must survive");

                // 2. Even if a record matches the decoy's EXACT pid/startTicks/exe/session AND exe is
                // in allowedBrowsers, it must STILL be spared when the live effective profile doesn't match!
                BrowserProcessRecord exactHandleWrongProfile = new BrowserProcessRecord();
                exactHandleWrongProfile.Pid = decoy.Id;
                exactHandleWrongProfile.StartTicks = decoyStart;
                exactHandleWrongProfile.ExePath = decoyExe;
                exactHandleWrongProfile.SessionId = decoySession;
                exactHandleWrongProfile.ProfileDir = profileDir;
                LauncherLogic.WriteProtectedFileAtomic(statePath, LauncherLogic.FormatBrowserRecord(exactHandleWrongProfile));
                BrowserSession.EndStaleProfileBrowsers(
                    profileDir, statePath, new string[] { decoyExe }, delegate(string m) { logs.Add(m); });
                Assert(!decoy.HasExited, "recorded PID whose live effective profile does not match must survive");

                // 3. Wrong start time / wrong session must spare the process.
                Assert(!NativeMethods.TryTerminateVerifiedProcess(
                    decoy.Id, decoyStart + 100000, 0, decoyExe, decoySession, 1000, delegate(string m) { logs.Add(m); }),
                    "mismatched start time must not terminate");
                Assert(!decoy.HasExited, "decoy survived mismatched start time");

                Assert(!NativeMethods.TryTerminateVerifiedProcess(
                    decoy.Id, decoyStart, 0, decoyExe, decoySession + 99, 1000, delegate(string m) { logs.Add(m); }),
                    "mismatched session must not terminate");
                Assert(!decoy.HasExited, "decoy survived mismatched session");

                // 4. Exact verified identity terminates cleanly.
                Assert(NativeMethods.TryTerminateVerifiedProcess(
                    decoy.Id, decoyStart, 0, decoyExe, decoySession, 5000, delegate(string m) { logs.Add(m); }),
                    "exact verified identity terminates");
                Assert(decoy.WaitForExit(3000), "verified process exited");
            }
            finally
            {
                try { decoy.Kill(); } catch { }
                decoy.Dispose();
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestWindowWords()
        {
            foreach (string word in new string[] { "minimize", "maximize", "close" })
            {
                Assert(AppWindowLogic.IsWindowWord(word), word);
            }
            foreach (string word in new string[] { null, "", "Close", "close ", "retry", "logs", "minimize;close" })
            {
                Assert(!AppWindowLogic.IsWindowWord(word), "not a window word: " + word);
            }

            const string App = "http://127.0.0.1:47300";
            Assert(AppWindowLogic.AppOrigin(App + "/channels?channel=x#top") == App, "an app page's server");
            Assert(AppWindowLogic.AppOrigin("http://127.0.0.1:47301/") != App, "another local server isn't the app");
            Assert(AppWindowLogic.AppOrigin("https://example.com/") == null, "a website");
            Assert(AppWindowLogic.AppOrigin("http://127.0.0.1.example.com:47300/") == null, "a look-alike");
            Assert(AppWindowLogic.AppOrigin("file:///C:/x.html") == null, "a file");
            Assert(AppWindowLogic.AppOrigin(null) == null, "no address");
        }

        private static void TestPageRecovery()
        {
            Assert(PageRecovery.Meaning("BrowserProcessExited") == ProcessFailure.EverythingGone, "all of WebView2");
            Assert(PageRecovery.Meaning("RenderProcessExited") == ProcessFailure.PageGone, "the page");
            Assert(PageRecovery.Meaning("RenderProcessUnresponsive") == ProcessFailure.PageHangs, "a page that hangs");
            Assert(PageRecovery.Meaning("UtilityProcessExited") == ProcessFailure.MaybeSignedOut, "the network process is one of these");
            foreach (string other in new string[] { "GpuProcessExited", "FrameRenderProcessExited", "SandboxHelperProcessExited", "SomethingNew", null })
            {
                Assert(PageRecovery.Meaning(other) == ProcessFailure.Harmless, "nothing to do: " + other);
            }

            DateTime now = new DateTime(2030, 1, 1, 12, 0, 0, DateTimeKind.Utc);
            PageRecovery page = new PageRecovery();
            Assert(page.Add(ProcessFailure.PageGone), "wait after the first");
            Assert(page.PageGone, "gone until it's reloaded");
            Assert(page.Next(false, now) == RecoveryStep.Reload, "the page alone: the same page again");
            Assert(!page.PageGone, "it's back");

            // An audio or storage process: the cookie is still there, so the page is left alone.
            PageRecovery helper = new PageRecovery();
            Assert(helper.Add(ProcessFailure.MaybeSignedOut), "wait after a helper too");
            Assert(helper.Next(false, now) == RecoveryStep.Nothing, "nothing was lost");
            Assert(helper.Add(ProcessFailure.MaybeSignedOut), "the next one is looked at again");
            Assert(helper.Next(true, now) == RecoveryStep.Reload, "the network process: signed out");

            // Together, in either order: one reload.
            ProcessFailure[][] orders = new ProcessFailure[][]
            {
                new ProcessFailure[] { ProcessFailure.PageGone, ProcessFailure.MaybeSignedOut, ProcessFailure.MaybeSignedOut },
                new ProcessFailure[] { ProcessFailure.MaybeSignedOut, ProcessFailure.MaybeSignedOut, ProcessFailure.PageGone }
            };
            foreach (ProcessFailure[] order in orders)
            {
                PageRecovery burst = new PageRecovery();
                Assert(burst.Add(order[0]), "the first starts the wait");
                Assert(!burst.Add(order[1]) && !burst.Add(order[2]), "the others are part of it");
                Assert(burst.PageGone, "the page is one of them");
                Assert(burst.Next(true, now) == RecoveryStep.Reload, "one reload for all");
            }
        }

        private static void TestPageRecoveryLimit()
        {
            DateTime start = new DateTime(2030, 1, 1, 12, 0, 0, DateTimeKind.Utc);
            PageRecovery recovery = new PageRecovery();
            for (int i = 0; i < PageRecovery.Limit; i++)
            {
                // A helper that took nothing with it doesn't count.
                recovery.Add(ProcessFailure.MaybeSignedOut);
                Assert(recovery.Next(false, start.AddSeconds(i)) == RecoveryStep.Nothing, "nothing lost");
                recovery.Add(ProcessFailure.PageGone);
                Assert(recovery.Next(true, start.AddSeconds(i)) == RecoveryStep.Reload, "reload " + (i + 1));
            }
            recovery.Add(ProcessFailure.PageGone);
            Assert(recovery.Next(false, start.AddSeconds(10)) == RecoveryStep.GiveUp, "one too many");
            Assert(recovery.PageGone, "the page is still gone");

            recovery.Add(ProcessFailure.PageGone);
            Assert(recovery.Next(false, start.AddSeconds(61)) == RecoveryStep.Reload, "fine again after a quiet minute");
        }

        private static void TestMaximizedScript()
        {
            // web/src/lib/app-window.ts reads this name after an error.
            Assert(AppWindowLogic.MaximizedScript(true).Contains("window.autoclipperMaximized=true"), "maximized");
            Assert(AppWindowLogic.MaximizedScript(false).Contains("window.autoclipperMaximized=false"), "not maximized");
        }

        private static void TestTopEdgeHit()
        {
            Assert(AppWindowLogic.TopEdgeHit(0, 1000, 15) == 13, "top left");
            Assert(AppWindowLogic.TopEdgeHit(14, 1000, 15) == 13, "still the left corner");
            Assert(AppWindowLogic.TopEdgeHit(15, 1000, 15) == 12, "the edge");
            Assert(AppWindowLogic.TopEdgeHit(984, 1000, 15) == 12, "still the edge");
            Assert(AppWindowLogic.TopEdgeHit(985, 1000, 15) == 14, "top right");
        }

        private static void TestPreferAppWindow()
        {
            Assert(LauncherLogic.PreferAppWindow(null), "default is AutoClipper's own window");
            Assert(LauncherLogic.PreferAppWindow(""), "empty setting");
            Assert(LauncherLogic.PreferAppWindow("webview2"), "other values keep the own window");
            Assert(!LauncherLogic.PreferAppWindow(" Browser "), "AUTOCLIPPER_WINDOW=browser keeps the browser");
        }

        private static void TestAppWindowNavigation()
        {
            Assert(AppWindowLogic.ClassifyNavigation("http://127.0.0.1:47300/results/123") == NavigationAction.Allow, "app page");
            Assert(AppWindowLogic.ClassifyNavigation("http://127.0.0.1:47301/api/v1/exports/abc/file") == NavigationAction.Allow, "API download");
            Assert(AppWindowLogic.ClassifyNavigation("http://localhost:47300/") == NavigationAction.Allow, "localhost");
            Assert(AppWindowLogic.ClassifyNavigation("http://[::1]:47300/") == NavigationAction.Allow, "IPv6 loopback");
            Assert(AppWindowLogic.ClassifyNavigation("about:blank") == NavigationAction.Allow, "about:blank");
            Assert(AppWindowLogic.ClassifyNavigation("blob:http://127.0.0.1:47300/1b2c") == NavigationAction.Allow, "own blob");
            Assert(AppWindowLogic.ClassifyNavigation("blob:https://example.com/1b2c") == NavigationAction.Block, "foreign blob");
            Assert(AppWindowLogic.ClassifyNavigation("https://dev.twitch.tv/console/apps") == NavigationAction.OpenOutside, "Twitch console");
            Assert(AppWindowLogic.ClassifyNavigation("http://example.com/") == NavigationAction.OpenOutside, "plain web link");
            Assert(AppWindowLogic.ClassifyNavigation("https://127.0.0.1:47300/") == NavigationAction.OpenOutside, "https loopback isn't ours");
            Assert(AppWindowLogic.ClassifyNavigation("http://127.0.0.1.example.com/") == NavigationAction.OpenOutside, "lookalike host");
            Assert(AppWindowLogic.ClassifyNavigation("mailto:someone@example.com") == NavigationAction.OpenOutside, "mailto");
            Assert(AppWindowLogic.ClassifyNavigation("file:///C:/Windows/win.ini") == NavigationAction.Block, "file");
            Assert(AppWindowLogic.ClassifyNavigation("javascript:alert(1)") == NavigationAction.Block, "javascript");
            Assert(AppWindowLogic.ClassifyNavigation("about:settings") == NavigationAction.Block, "about pages");
            Assert(AppWindowLogic.ClassifyNavigation("ms-settings:") == NavigationAction.Block, "custom scheme");
            Assert(AppWindowLogic.ClassifyNavigation("") == NavigationAction.Block, "empty");
            Assert(AppWindowLogic.ClassifyNavigation("not a url") == NavigationAction.Block, "garbage");

            // The start page is one local file, however its address is escaped.
            Assert(AppWindowLogic.IsSameFile("file:///C:/It%27s%20here/setup.html", "file:///c:/It's here/setup.html"), "same file");
            Assert(!AppWindowLogic.IsSameFile("file:///C:/other/setup.html", "file:///C:/app/setup.html"), "another file");
            Assert(!AppWindowLogic.IsSameFile("https://example.com/setup.html", "file:///C:/app/setup.html"), "a web page");
            Assert(!AppWindowLogic.IsSameFile("", "file:///C:/app/setup.html"), "no address");

            // Ready means signed in and on one of AutoClipper's own pages.
            Assert(AppWindowLogic.IsAppPageLoaded("http://127.0.0.1:47300/", 200), "app page loaded");
            Assert(AppWindowLogic.IsAppPageLoaded("http://127.0.0.1:47300/library", 0), "status unknown");
            Assert(!AppWindowLogic.IsAppPageLoaded("http://127.0.0.1:47301/desktop-session", 401), "rejected ticket");
            Assert(!AppWindowLogic.IsAppPageLoaded("file:///C:/state/desktop-handoff.html", 0), "handoff file");
            Assert(!AppWindowLogic.IsAppPageLoaded("https://example.com/", 200), "outside page");
            Assert(!AppWindowLogic.IsAppPageLoaded(null, 200), "no page");

            // target=_blank never opens a second app window.
            Assert(AppWindowLogic.ClassifyNewWindow("https://github.com/") == NavigationAction.OpenOutside, "new window web link");
            Assert(AppWindowLogic.ClassifyNewWindow("http://127.0.0.1:47301/api/v1/exports/a/file") == NavigationAction.OpenOutside, "new window app link");
            Assert(AppWindowLogic.ClassifyNewWindow("about:blank") == NavigationAction.Block, "new blank window");
            Assert(AppWindowLogic.ClassifyNewWindow("file:///C:/x") == NavigationAction.Block, "new file window");
        }

        private static void TestAppWindowTitle()
        {
            Assert(AppWindowLogic.WindowTitle(null) == "AutoClipper", "null title");
            Assert(AppWindowLogic.WindowTitle("  ") == "AutoClipper", "blank title");
            Assert(AppWindowLogic.WindowTitle("127.0.0.1:47300/results") == "AutoClipper", "address as title");
            Assert(AppWindowLogic.WindowTitle("http://127.0.0.1:47300/") == "AutoClipper", "url as title");
            Assert(AppWindowLogic.WindowTitle(" Results · AutoClipper ") == "Results · AutoClipper", "page title");
        }

        private static void TestAppWindowPlacement()
        {
            Rectangle bounds;
            bool maximized;
            string text = AppWindowLogic.FormatPlacement(new Rectangle(-1800, 40, 1360, 860), true);
            Assert(text == "-1800,40,1360,860,1", "format");
            Assert(AppWindowLogic.TryParsePlacement(text + "\r\n", out bounds, out maximized), "parse");
            Assert(bounds == new Rectangle(-1800, 40, 1360, 860) && maximized, "round trip");
            Assert(!AppWindowLogic.TryParsePlacement("1,2,3,4", out bounds, out maximized), "too few parts");
            Assert(!AppWindowLogic.TryParsePlacement("1,2,0,4,0", out bounds, out maximized), "zero width");
            Assert(!AppWindowLogic.TryParsePlacement("1,2,3,4,2", out bounds, out maximized), "bad maximized flag");
            Assert(!AppWindowLogic.TryParsePlacement("a,2,3,4,0", out bounds, out maximized), "not a number");
            Assert(!AppWindowLogic.TryParsePlacement(null, out bounds, out maximized), "missing file");

            Rectangle primary = new Rectangle(0, 0, 1920, 1040);
            Rectangle left = new Rectangle(-1920, 0, 1920, 1040);
            Size min = new Size(760, 520);
            Rectangle[] both = new Rectangle[] { primary, left };
            Assert(AppWindowLogic.FitPlacement(new Rectangle(100, 50, 1360, 860), both, min) == new Rectangle(100, 50, 1360, 860), "fits as saved");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(-1800, 40, 1360, 860), both, min) == new Rectangle(-1800, 40, 1360, 860), "second monitor");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(-1800, 40, 1360, 860), new Rectangle[] { primary }, min) == Rectangle.Empty, "unplugged monitor");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(1800, 40, 1360, 860), new Rectangle[] { primary }, min) == Rectangle.Empty, "title bar off screen");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(100, 1030, 1360, 860), new Rectangle[] { primary }, min) == Rectangle.Empty, "below the screen");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(1000, 400, 1360, 860), new Rectangle[] { primary }, min) == new Rectangle(560, 180, 1360, 860), "pulled fully onto the screen");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(10, 10, 300, 200), new Rectangle[] { primary }, min) == new Rectangle(10, 10, 760, 520), "grown to the minimum");
            Assert(AppWindowLogic.FitPlacement(new Rectangle(0, 0, 4000, 3000), new Rectangle[] { primary }, min) == primary, "shrunk to the screen");

            Assert(AppWindowLogic.ScaleToScreen(new Size(1360, 860), 96f, primary) == new Size(1360, 860), "100%");
            Assert(AppWindowLogic.ScaleToScreen(new Size(1360, 860), 144f, new Rectangle(0, 0, 2880, 1680)) == new Size(2040, 1290), "150%");
            Assert(AppWindowLogic.ScaleToScreen(new Size(1360, 860), 144f, primary) == new Size(1920, 1040), "kept on a small screen");
        }

        private static void TestAppWindowDpiScope()
        {
            using (Form before = new Form())
            {
                Assert(!NativeMethods.IsPerMonitorV2Window(before.Handle), "launcher windows start system DPI aware");
            }

            IntPtr previous = NativeMethods.TryEnterPerMonitorV2();
            Assert(previous != IntPtr.Zero, "per-monitor v2 is available on this Windows");
            try
            {
                Assert(NativeMethods.ThreadDpiAwarenessIs(NativeMethods.DpiAwarenessContextPerMonitorV2),
                    "the app window's thread is per-monitor v2 while it runs");
                using (Form appWindow = new Form())
                {
                    Assert(NativeMethods.IsPerMonitorV2Window(appWindow.Handle), "the app window is per-monitor v2");
                }
            }
            finally
            {
                NativeMethods.RestoreThreadDpiAwareness(previous);
            }

            Assert(!NativeMethods.ThreadDpiAwarenessIs(NativeMethods.DpiAwarenessContextPerMonitorV2),
                "the thread goes back to its old awareness");
            using (Form after = new Form())
            {
                Assert(!NativeMethods.IsPerMonitorV2Window(after.Handle), "later launcher windows aren't per-monitor");
            }
        }

        private static void TestDevToolsAllowed()
        {
            Assert(!AppWindowLogic.DevToolsAllowed(null), "no setting: no DevTools");
            Assert(!AppWindowLogic.DevToolsAllowed(""), "empty setting: no DevTools");
            Assert(!AppWindowLogic.DevToolsAllowed("browser"), "browser setting: no DevTools");
            Assert(AppWindowLogic.DevToolsAllowed("devtools"), "devtools turns them on");
            Assert(AppWindowLogic.DevToolsAllowed(" DevTools "), "case and spaces don't matter");
            Assert(AppWindowLogic.LoadTimeoutMs == 75000, "the window gives a slow WebView2 75 s, less than the ticket's 90 s");
        }

        private static void TestWorthAnotherRun()
        {
            const long Quick = 2000, Slow = SetupLogic.SilentNetworkMs + 30000, Megabytes = 9800000;
            Assert(SetupLogic.WorthAnotherRun(SetupFailure.Network, Quick, 0), "dropped at once");
            Assert(SetupLogic.WorthAnotherRun(SetupFailure.Network, Slow, Megabytes), "dropped near the end");
            // uv leaves a 1-byte .gitignore even when nothing answers.
            Assert(!SetupLogic.WorthAnotherRun(SetupFailure.Network, Slow, 1), "never answered");
            Assert(SetupLogic.WorthAnotherRun(SetupFailure.Locked, Slow, 0), "a held file after a slow install");
            Assert(!SetupLogic.WorthAnotherRun(SetupFailure.Other, Quick, Megabytes), "anything else");
        }

        private static void TestSetupEvent()
        {
            Assert(SetupLogic.SetupEvent("ready") == "{\"event\":\"ready\"}", "an event alone");
            Assert(
                SetupLogic.SetupEvent("progress", "percent", 42, "intro", true, "action", null)
                    == "{\"event\":\"progress\",\"percent\":42,\"intro\":true,\"action\":null}",
                "numbers, flags and nothing");
            string json = SetupLogic.SetupEvent("error", "message", "\"b\" \\ </script>\n\u00e9");
            Assert(
                json == @"{""event"":""error"",""message"":""\u0022b\u0022 \u005c \u003c/script>\u000a\u00e9""}",
                "text can't end the string or the page: " + json);
        }

        private static void TestHasOpenedBefore()
        {
            string root = Path.Combine(Path.GetTempPath(), "ac-opened-" + Guid.NewGuid().ToString("N"));
            string browser = Path.Combine(root, "edge-profile");
            string window = Path.Combine(root, "app-window");
            try
            {
                Assert(!LauncherLogic.HasOpenedBefore(browser, window), "nothing there yet");
                // A setup closed halfway leaves a WebView2 profile that never showed the app.
                Directory.CreateDirectory(window);
                LauncherLogic.CopyBrowserStorageOnce(browser, window);
                Directory.CreateDirectory(Path.Combine(window, "EBWebView"));
                Assert(!LauncherLogic.HasOpenedBefore(browser, window), "only setup was shown");
                Assert(LauncherLogic.IntroToTell(window) == null, "the welcome isn't over");
                File.WriteAllText(Path.Combine(window, LauncherLogic.IntroFileName), SetupLogic.IntroSkipped);
                Assert(LauncherLogic.IntroToTell(window) == SetupLogic.IntroSkipped, "skipped, and the app never showed");
                LauncherLogic.AppWindowOpened(window);
                Assert(LauncherLogic.IntroToTell(window) == null, "the app knows by itself now");
                Assert(LauncherLogic.HasOpenedBefore(browser, window), "opened in its own window");
                Directory.Delete(window, true);
                Directory.CreateDirectory(Path.Combine(browser, "Default"));
                Assert(LauncherLogic.HasOpenedBefore(browser, window), "opened in the browser's window");
            }
            finally
            {
                try { Directory.Delete(root, true); } catch { }
            }
        }

        private static void TestCopyBrowserStorageOnce()
        {
            string root = Path.Combine(Path.GetTempPath(), "ac-storage-" + Guid.NewGuid().ToString("N"));
            try
            {
                string profile = Path.Combine(root, "edge-profile");
                string window = Path.Combine(root, "app-window");
                Assert(!LauncherLogic.CopyBrowserStorageOnce(profile, window), "nothing to copy");
                Assert(!Directory.Exists(window), "no folder made when there's nothing to copy");

                string storage = Path.Combine(profile, "Default", "Local Storage", "leveldb");
                Directory.CreateDirectory(storage);
                File.WriteAllText(Path.Combine(storage, "000003.log"), "trims");
                File.WriteAllText(Path.Combine(storage, "CURRENT"), "MANIFEST-000001");
                File.WriteAllText(Path.Combine(storage, "LOCK"), "");
                File.WriteAllText(Path.Combine(profile, "Default", "Cookies"), "not copied");

                Assert(LauncherLogic.CopyBrowserStorageOnce(profile, window), "copied");
                string copied = Path.Combine(window, "EBWebView", "Default", "Local Storage", "leveldb");
                Assert(File.ReadAllText(Path.Combine(copied, "000003.log")) == "trims", "data copied");
                Assert(File.Exists(Path.Combine(copied, "CURRENT")), "manifest pointer copied");
                Assert(!File.Exists(Path.Combine(copied, "LOCK")), "lock file left behind");
                Assert(!File.Exists(Path.Combine(window, "EBWebView", "Default", "Cookies")), "only Local Storage");
                Assert(Directory.GetDirectories(window).Length == 1, "no staging folder left over");

                // Once the app window has its own profile, later launches never overwrite it.
                File.WriteAllText(Path.Combine(storage, "000003.log"), "older browser data");
                LauncherLogic.AppWindowOpened(window);
                Assert(!LauncherLogic.CopyBrowserStorageOnce(profile, window), "copies only once");
                Assert(File.ReadAllText(Path.Combine(copied, "000003.log")) == "trims", "app window data kept");

                // A WebView2 that never showed the app leaves its profile behind, and the user
                // works in the browser window: the next launch still brings that data over.
                Directory.Delete(window, true);
                Directory.CreateDirectory(window);
                LauncherLogic.CopyBrowserStorageOnce(profile + "-missing", window);
                Directory.CreateDirectory(Path.Combine(window, "EBWebView", "Default"));
                Assert(LauncherLogic.CopyBrowserStorageOnce(profile, window), "copied after a failed first try");
                Assert(File.ReadAllText(Path.Combine(copied, "000003.log")) == "older browser data", "the browser's data");

                // A window from before the note existed has opened: its data stays.
                LauncherLogic.AppWindowOpened(window);
                File.WriteAllText(Path.Combine(copied, "000003.log"), "window data");
                Assert(!LauncherLogic.CopyBrowserStorageOnce(profile, window), "no note: never copied over");
                Assert(File.ReadAllText(Path.Combine(copied, "000003.log")) == "window data", "window data kept");
            }
            finally
            {
                try { Directory.Delete(root, true); } catch { }
            }
        }

        private static void TestCopyBrowserStorageHeld()
        {
            string root = Path.Combine(Path.GetTempPath(), "ac-storage-" + Guid.NewGuid().ToString("N"));
            try
            {
                string profile = Path.Combine(root, "edge-profile");
                string window = Path.Combine(root, "app-window");
                string storage = Path.Combine(profile, "Default", "Local Storage");
                Directory.CreateDirectory(storage);
                Directory.CreateDirectory(window);
                for (int i = 0; i < 200; i++)
                {
                    File.WriteAllText(Path.Combine(storage, i.ToString("000")), "trims");
                }
                // Like a scanner: open the first copied file as soon as it's there, for a moment.
                bool held = false;
                Thread scanner = new Thread(delegate()
                {
                    DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                    while (!held && DateTime.UtcNow < deadline)
                    {
                        foreach (string copy in Directory.GetDirectories(window, "EBWebView.copy-*"))
                        {
                            string first = Path.Combine(copy, "Default", "Local Storage", "000");
                            if (!File.Exists(first))
                            {
                                continue;
                            }
                            try
                            {
                                using (new FileStream(first, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                                {
                                    held = true;
                                    Thread.Sleep(600);
                                }
                            }
                            catch (IOException) { } // Still being written.
                        }
                    }
                });
                scanner.Start();
                bool copied = LauncherLogic.CopyBrowserStorageOnce(profile, window);
                scanner.Join();
                Assert(held, "the copy was held");
                Assert(copied, "copied once it was free");
                Assert(Directory.GetFiles(Path.Combine(window, "EBWebView", "Default", "Local Storage")).Length == 200, "all of it");
            }
            finally
            {
                try { Directory.Delete(root, true); } catch { }
            }
        }

        private static void TestQuoteArg()
        {
            Assert(LauncherLogic.QuoteArg("simple") == "simple", "plain arg unquoted");
            Assert(LauncherLogic.QuoteArg(@"C:\Program Files\AutoClipper") == "\"C:\\Program Files\\AutoClipper\"", "spaces quoted");
            Assert(LauncherLogic.QuoteArg("") == "\"\"", "empty arg quoted");
        }

        private static void TestPythonEnvironmentIsolation()
        {
            string[] names =
            {
                "PYTHONPATH",
                "PYTHONHOME",
                "PYTHONSTARTUP",
                "PYTHONSAFEPATH",
                "VIRTUAL_ENV",
                "CONDA_PREFIX",
                "UV_PYTHON",
                "UV_OFFLINE",
                "UV_CUSTOM_SETTING",
            };
            Dictionary<string, string> original = new Dictionary<string, string>();
            try
            {
                foreach (string name in names)
                {
                    original[name] = Environment.GetEnvironmentVariable(name);
                    Environment.SetEnvironmentVariable(name, "user-" + name);
                }

                Dictionary<string, string> overrides = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                overrides["PYTHONUTF8"] = "1";
                overrides["UV_PROJECT_ENVIRONMENT"] = @"C:\install\.venv";

                IntPtr isolatedBlock = IntPtr.Zero;
                IntPtr inheritedBlock = IntPtr.Zero;
                try
                {
                    isolatedBlock = ChildProcess.BuildEnvironmentBlock(overrides, true);
                    inheritedBlock = ChildProcess.BuildEnvironmentBlock(overrides, false);
                    string isolated = ReadEnvironmentBlock(isolatedBlock);
                    string inherited = ReadEnvironmentBlock(inheritedBlock);
                    foreach (string name in names)
                    {
                        Assert(!EnvironmentBlockHas(isolated, name + "=user-" + name),
                            "isolated child must not inherit " + name);
                        Assert(EnvironmentBlockHas(inherited, name + "=user-" + name),
                            "non-isolated child keeps " + name);
                        Assert(LauncherLogic.IsUserPythonEnvironmentVariable(name),
                            name + " is a user Python setting");
                    }
                    Assert(EnvironmentBlockHas(isolated, "PYTHONUTF8=1"), "launcher's PYTHONUTF8 is kept");
                    Assert(EnvironmentBlockHas(isolated, @"UV_PROJECT_ENVIRONMENT=C:\install\.venv"),
                        "launcher's UV_PROJECT_ENVIRONMENT is kept");
                    Assert(!LauncherLogic.IsUserPythonEnvironmentVariable("PYTHONUTF8"),
                        "launcher's own PYTHONUTF8 is not dropped");
                    Assert(!LauncherLogic.IsUserPythonEnvironmentVariable("PATH"), "ordinary variables stay");
                }
                finally
                {
                    if (isolatedBlock != IntPtr.Zero) Marshal.FreeHGlobal(isolatedBlock);
                    if (inheritedBlock != IntPtr.Zero) Marshal.FreeHGlobal(inheritedBlock);
                }
            }
            finally
            {
                foreach (string name in names)
                {
                    Environment.SetEnvironmentVariable(name, original[name]);
                }
            }
        }

        private static string ReadEnvironmentBlock(IntPtr block)
        {
            StringBuilder text = new StringBuilder();
            int offset = 0;
            while (true)
            {
                string entry = Marshal.PtrToStringUni(new IntPtr(block.ToInt64() + offset * 2));
                if (string.IsNullOrEmpty(entry))
                {
                    break;
                }
                text.Append(entry).Append('\n');
                offset += entry.Length + 1;
            }
            return text.ToString();
        }

        private static bool EnvironmentBlockHas(string block, string entry)
        {
            return ("\n" + block).IndexOf("\n" + entry + "\n", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static void TestBuildBackendServeArguments()
        {
            string args = LauncherLogic.BuildBackendServeArguments(
                47301,
                false,
                @"C:\Users\Test User\AutoClipper\app\configs",
                "launch-abc");
            Assert(args.StartsWith("serve --host 127.0.0.1 --port 47301 --jobs pipeline ", StringComparison.Ordinal), "pipeline serve prefix");
            Assert(args.Contains("--allowed-hosts 127.0.0.1:47301,localhost:47301"), "allowed-hosts flag");
            Assert(args.Contains("--instance-id launch-abc"), "instance-id flag");
            Assert(args.EndsWith(" --desktop", StringComparison.Ordinal), "desktop flag for plain setup help");
            Assert(args.Contains("\"C:\\Users\\Test User\\AutoClipper\\app\\configs\\lexicon.yaml\""), "quoted config path");

            string mockArgs = LauncherLogic.BuildBackendServeArguments(47301, true, @"C:\cfg", "launch-xyz");
            Assert(mockArgs.Contains("--jobs mock "), "mock runner flag");
        }

        private static void MakeJunction(string link, string target)
        {
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + link + "\" \"" + target + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            using (Process p = Process.Start(psi))
            {
                p.StandardOutput.ReadToEnd();
                p.WaitForExit();
                Assert(p.ExitCode == 0 && Directory.Exists(link), "mklink /J " + link);
            }
        }

        private static void TestInstallFolderCheck()
        {
            string root = Path.Combine(Path.GetTempPath(), "ac-folder-check-" + Guid.NewGuid().ToString("N"));
            string install = Path.Combine(root, "install");
            string outside = Path.Combine(root, "outside");
            string sentinel = Path.Combine(outside, "keep.txt");
            Directory.CreateDirectory(Path.Combine(install, @"runtime\uv"));
            Directory.CreateDirectory(Path.Combine(install, @"app"));
            Directory.CreateDirectory(outside);
            File.WriteAllText(sentinel, "keep");
            try
            {
                string detail;
                Assert(LauncherLogic.CheckInstallFolder(install, out detail) == LauncherLogic.UnmarkedInstallFolderMessage, "unmarked folder refused");
                Assert(detail.Contains(LauncherLogic.InstallMarkerName), "unmarked detail");

                File.WriteAllText(Path.Combine(install, LauncherLogic.InstallMarkerName), "AutoClipper");
                Assert(LauncherLogic.CheckInstallFolder(install, out detail) == null && detail == null, "marked real folder allowed");
                Assert(!LauncherLogic.IsRedirected(Path.Combine(install, ".venv")), "missing path isn't redirected");

                // Each managed path, and the folder itself, refused when it is a junction.
                string[] cases = { "runtime", @"runtime\node", ".venv", "app" };
                foreach (string relative in cases)
                {
                    string link = Path.Combine(install, relative);
                    string moved = link + ".real";
                    bool existed = Directory.Exists(link);
                    if (existed)
                    {
                        Directory.Move(link, moved);
                    }
                    MakeJunction(link, outside);
                    try
                    {
                        string message = LauncherLogic.CheckInstallFolder(install, out detail);
                        Assert(message == LauncherLogic.RedirectedInstallFolderMessage, relative + " junction refused");
                        Assert(detail == relative + " is a junction or symlink", relative + " detail: " + detail);
                    }
                    finally
                    {
                        Directory.Delete(link);
                        if (existed)
                        {
                            Directory.Move(moved, link);
                        }
                    }
                }

                // A junction deeper than a managed child (runtime\uv's parent) is caught at runtime.
                Directory.Move(Path.Combine(install, "runtime"), Path.Combine(root, "runtime-real"));
                MakeJunction(Path.Combine(install, "runtime"), Path.Combine(root, "runtime-real"));
                Assert(LauncherLogic.FindRedirectedPath(install) == "runtime", "parent junction found before its children");
                Directory.Delete(Path.Combine(install, "runtime"));
                Directory.Move(Path.Combine(root, "runtime-real"), Path.Combine(install, "runtime"));

                string linkedInstall = Path.Combine(root, "linked-install");
                MakeJunction(linkedInstall, install);
                Assert(LauncherLogic.FindRedirectedPath(linkedInstall) == ".", "install folder junction refused");
                Assert(LauncherLogic.FindRedirectedPath(linkedInstall + "\\") == ".", "trailing slash");
                Directory.Delete(linkedInstall);

                Assert(LauncherLogic.CheckInstallFolder(install, out detail) == null, "allowed again after links removed");
                Assert(File.ReadAllText(sentinel) == "keep", "checks never touch the link target");
                Assert(!LauncherLogic.RedirectedInstallFolderMessage.Contains(":\\"), "no paths on screen");
                Assert(LauncherLogic.RedirectedInstallFolderMessage.Split(' ').Length <= 20, "short redirect message");
                Assert(LauncherLogic.UnmarkedInstallFolderMessage.Split(' ').Length <= 20, "short unmarked message");
            }
            finally
            {
                foreach (string link in new[] { Path.Combine(root, "linked-install"), Path.Combine(install, "runtime") })
                {
                    if (LauncherLogic.IsRedirected(link) && Directory.Exists(link))
                    {
                        Directory.Delete(link);
                    }
                }
                Directory.Delete(root, true);
            }
        }

        private static void TestTranslateFriendlyError()
        {
            string netErr = LauncherLogic.TranslateFriendlyError(
                "setup",
                @"error: Failed to download `numpy` to C:\Users\Test\AppData\Local\uv: dns error: no such host");
            Assert(netErr.Contains("internet connection"), "friendly network message");
            Assert(!netErr.Contains("dns error"), "hides raw technical trace");
            Assert(!netErr.Contains(@":\"), "no file paths on screen");

            string backendExit = LauncherLogic.TranslateFriendlyError("backend", "exited with code 1");
            Assert(backendExit.Contains("server stopped") && backendExit.Contains("Repair"), "backend exit message");
            Assert(netErr.Contains("Try again"), "network message names the Try again button");
            string blocked = LauncherLogic.TranslateFriendlyError("setup", "cause: invalid peer certificate: UnknownIssuer");
            Assert(blocked.Contains("network is blocking") && blocked.Contains("Try again"), "certificate message names a way out");
            string held = LauncherLogic.TranslateFriendlyError("setup", "failed to rename file: Zugriff verweigert (os error 5)");
            Assert(held.Contains("antivirus"), "a held file points at antivirus, whatever Windows' language");
            Assert(LauncherLogic.TranslateFriendlyError("backend", "exited with code 1.\nrequest timed out").Contains("server stopped"),
                "a server's log doesn't turn its error into a download error");
            Assert(LauncherLogic.ErrorActionLabel("setup") == "Try again", "setup errors offer Try again");
            Assert(LauncherLogic.ErrorActionLabel("backend") == "Repair", "server errors offer Repair");

            string webTimeout = LauncherLogic.TranslateFriendlyError("web", "The web server did not respond within 120 seconds.");
            Assert(webTimeout.Contains("window") && webTimeout.Contains("didn't load"), "web timeout message");

            string jobErr = LauncherLogic.TranslateFriendlyError("job", "CreateJobObject failed");
            Assert(jobErr.Contains("background tasks"), "job error message");

            // A repair started while the app is open says to close it; the steps say so up front.
            Assert(LauncherLogic.RepairBlockedMessage.Contains("still open") && LauncherLogic.RepairBlockedMessage.Contains("Close it"),
                "blocked repair asks to close the app");
            Assert(LauncherLogic.CaptionsRetryQuestion.Contains("close AutoClipper, then"), "captions steps close the app first");
            Assert(!LauncherLogic.DataFolderErrorMessage.Contains(@":\") && LauncherLogic.DataFolderErrorMessage.Split(' ').Length <= 20,
                "data folder error is one short sentence without a path");
        }

        private static void TestClassifyFailure()
        {
            // Texts printed by uv 0.13.1.
            Assert(SetupLogic.ClassifyFailure(
                "error: Failed to fetch: https://pypi.org/simple/idna/\n  cause: client error (Connect)\n  cause: dns error\n"
                + "  cause: No such host is known. (os error 11001)") == SetupFailure.Network, "no internet");
            Assert(SetupLogic.ClassifyFailure(
                "  cause: tunnel error: failed to create underlying connection\n  cause: tcp connect error\n"
                + "  cause: Verbindung verweigert (os error 10061)") == SetupFailure.Network, "refusing proxy, translated Windows");
            Assert(SetupLogic.ClassifyFailure(
                "error: Failed to fetch: https://pypi.org/simple/idna/\n  cause: invalid peer certificate: UnknownIssuer")
                == SetupFailure.Certificate, "inspected traffic");
            Assert(SetupLogic.ClassifyFailure(
                "error: Failed to download `numpy==2.5.4`\n  cause: Access is denied. (os error 5)") == SetupFailure.Locked, "held while unpacking");
            Assert(SetupLogic.ClassifyFailure(
                "error: Failed to download `numpy==2.5.4`\n  cause: Espacio insuficiente (os error 112)") == SetupFailure.DiskSpace, "full disk");
            Assert(SetupLogic.ClassifyFailure("ImportError: DLL load failed while importing _ext") == SetupFailure.Other, "broken package");
            Assert(SetupLogic.ClassifyFailure(null) == SetupFailure.Other, "no text");
        }

        private static void TestRetryLocked()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-lock-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, "held.dll");
            File.WriteAllText(file, "x");
            FileStream holder = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.None);
            Thread release = new Thread(delegate() { Thread.Sleep(700); holder.Dispose(); });
            release.Start();
            SetupLogic.DeleteFolder(dir);
            release.Join();
            Assert(!Directory.Exists(dir), "deletes the folder once the file is free");
            SetupLogic.DeleteFolder(dir);

            int calls = 0;
            AssertThrows<FileNotFoundException>(delegate
            {
                SetupLogic.RetryLocked(delegate { calls++; throw new FileNotFoundException("gone"); });
            }, "other errors pass through");
            Assert(calls == 1, "other errors aren't retried");
        }

        private static void TestSetupSpace()
        {
            const long GB = 1024L * 1024 * 1024;
            long fresh = SetupLogic.BytesNeeded(280L * 1024 * 1024, 0);
            Assert(fresh > GB && fresh < 2 * GB, "a first launch needs one to two GB");
            Assert(SetupLogic.BytesNeeded(280L * 1024 * 1024, 5 * GB) == SetupLogic.MinimumSetupBytes, "a repair reuses the downloads");
            Assert(SetupLogic.SpaceMessage(fresh, fresh) == null, "exactly enough is enough");
            Assert(SetupLogic.SpaceMessage(fresh, null) == null, "an unknown amount never blocks setup");
            string message = SetupLogic.SpaceMessage(GB * 3 / 2, GB / 2);
            Assert(message.Contains("1.5 GB") && message.Contains("0.5 GB") && message.Contains("Free up"), "says both sizes and what to do");
        }

        private static void TestDetails()
        {
            string env = Path.Combine(Path.GetTempPath(), "ac-details-" + Guid.NewGuid().ToString("N") + ".env");
            File.WriteAllText(env, "TWITCH_CLIENT_ID=abc123clientid\nTWITCH_CLIENT_SECRET=\nAUTOCLIPPER_DATA_DIR=D:/clips\n");
            try
            {
                string home = "C:\\Users\\Jos\u00e9 \u00d1and\u00fa";
                string error = "failed at " + home + "\\AppData\\Local\\x.dll and c:/users/jos\u00e9 \u00d1and\u00fa/y\n"
                    + "repr 'C:\\\\Users\\\\Jos\u00e9 \u00d1and\u00fa\\\\z' short C:\\Users\\JOSAND~1\\t\n"
                    + "id abc123clientid via http://jose:hunter22@proxy.school.edu:8080\n"
                    + "AUTOCLIPPER_DESKTOP_SESSION_TOKEN=feedbeef Authorization: Bearer qwerty data D:/clips";
                string text = SetupLogic.FormatDetails(
                    "0.1.0", "10.0.22631", "downloading Python", SetupLogic.HidePrivateText(error, home, env), 1288490189L);
                foreach (string secret in new string[] { "Jos", "jos\u00e9", "JOSAND", "abc123", "hunter22", "feedbeef", "qwerty" })
                {
                    Assert(!text.Contains(secret), "hides " + secret + " in: " + text);
                }
                foreach (string kept in new string[] { "AutoClipper 0.1.0", "Windows 10.0.22631", "Step: downloading Python", "Free space: 1.2 GB",
                    "~\\AppData\\Local\\x.dll", "proxy.school.edu:8080", "D:/clips" })
                {
                    Assert(text.Contains(kept), "keeps " + kept + " in: " + text);
                }
                Assert(NativeMethods.WindowsVersion().StartsWith("10.0.", StringComparison.Ordinal), "the real Windows version");

                string log = new string('x', 5000);
                string cut = SetupLogic.FormatDetails("0.1.0", "10.0.22631", "starting AutoClipper", log + "the last line", null);
                Assert(cut.Length < 4200 && cut.EndsWith("the last line", StringComparison.Ordinal), "keeps the end of a long log");
            }
            finally
            {
                File.Delete(env);
            }
        }

        private static void TestInstancePipe()
        {
            string pipeName = InstancePipe.PipeName(
                Process.GetCurrentProcess().SessionId,
                "test" + Guid.NewGuid().ToString("N").Substring(0, 12));
            Assert(pipeName.Contains("-" + Process.GetCurrentProcess().SessionId + "-"), "pipe name includes session id");

            // Check SDDL and actual kernel DACL on the created pipe.
            string logonSid = InstancePipe.CurrentLogonSid();
            string sddl = InstancePipe.PipeSddl(logonSid);
            Assert(sddl.Contains("(D;;GA;;;NU)") && sddl.Contains(logonSid), "SDDL denies network and allows logon SID");

            using (NamedPipeServerStream probeServer = InstancePipe.CreateServer(pipeName + "-acl"))
            {
                PipeSecurity sec = probeServer.GetAccessControl();
                Assert(sec.AreAccessRulesProtected, "pipe DACL is protected");
                AuthorizationRuleCollection rules = sec.GetAccessRules(true, true, typeof(SecurityIdentifier));
                SecurityIdentifier world = new SecurityIdentifier(WellKnownSidType.WorldSid, null);
                SecurityIdentifier anon = new SecurityIdentifier(WellKnownSidType.AnonymousSid, null);
                SecurityIdentifier expected = new SecurityIdentifier(logonSid);
                bool foundAllowedSid = false;
                foreach (PipeAccessRule rule in rules)
                {
                    Assert(!rule.IdentityReference.Equals(world), "pipe must not grant Everyone");
                    Assert(!rule.IdentityReference.Equals(anon), "pipe must not grant Anonymous");
                    if (rule.IdentityReference.Equals(expected) && rule.AccessControlType == AccessControlType.Allow)
                    {
                        foundAllowedSid = true;
                    }
                }
                Assert(foundAllowedSid, "pipe grants current logon SID");
            }

            // Test repeated FOCUS round-trips, over-long message rejection, and stalled client timeout.
            bool stopping = false;
            int focusCount = 0;
            List<string> pipeLogs = new List<string>();
            Thread thread = InstancePipe.StartServer(
                pipeName,
                delegate { return stopping; },
                delegate { Interlocked.Increment(ref focusCount); },
                delegate(string msg) { lock (pipeLogs) { pipeLogs.Add(msg); } });
            try
            {
                // Give the server thread a moment to create the pipe.
                Thread.Sleep(100);
                for (int i = 0; i < 3; i++)
                {
                    Assert(InstancePipe.SignalFocus(pipeName, 2000), "focus round-trip " + (i + 1));
                }
                Assert(focusCount == 3, "expected 3 focus callbacks, got " + focusCount);

                // Over-long message (> MaxMessageBytes) is ignored without triggering focus.
                using (NamedPipeClientStream bad = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous))
                {
                    bad.Connect(2000);
                    byte[] junk = Encoding.ASCII.GetBytes(new string('A', InstancePipe.MaxMessageBytes + 20) + "\n");
                    bad.Write(junk, 0, junk.Length);
                    bad.Flush();
                    string reply = InstancePipe.ReadLineBounded(bad, InstancePipe.MaxMessageBytes, 500);
                    Assert(reply == null, "over-long command rejected");
                }
                Assert(focusCount == 3, "over-long command did not invoke focus");

                // Stalled client that sends nothing times out and frees the pipe for the next real launch.
                using (NamedPipeClientStream stalled = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous))
                {
                    stalled.Connect(2000);
                    Thread.Sleep(InstancePipe.ReadTimeoutMs + 400);
                }
                Assert(InstancePipe.SignalFocus(pipeName, 3000), "focus succeeds after stalled client");
                Assert(focusCount == 4, "expected 4th focus callback after stalled client");
            }
            finally
            {
                stopping = true;
                thread.Join(2000);
            }
        }

        private static void TestJobKillsGrandchild()
        {
            int childPid = 0;
            int grandchildPid = 0;
            ManualResetEvent gotGrandchild = new ManualResetEvent(false);

            using (NativeMethods.ChildProcessJob job = new NativeMethods.ChildProcessJob())
            {
                // Not PowerShell: starting two of them can take over 20 s on a busy PC.
                using (ChildProcess child = ChildProcess.Start(
                    "grandchild-test",
                    Application.ExecutablePath,
                    StartAnotherAndWait,
                    null,
                    null,
                    job,
                    delegate(string line)
                    {
                        if (line != null && line.StartsWith("GC_PID=", StringComparison.Ordinal))
                        {
                            int parsed;
                            if (int.TryParse(line.Substring(7).Trim(), out parsed))
                            {
                                grandchildPid = parsed;
                                gotGrandchild.Set();
                            }
                        }
                    }))
                {
                    childPid = child.Id;
                    Assert(gotGrandchild.WaitOne(45000), "timed out waiting for grandchild PID");
                    Assert(grandchildPid > 0, "valid grandchild PID");
                    Assert(IsProcessAlive(childPid), "child alive before job terminate");
                    Assert(IsProcessAlive(grandchildPid), "grandchild alive before job terminate");
                    Assert(job.QueryActiveProcessCount() >= 2, "job tracks both child and grandchild");
                    Assert(job.TerminateAndWait(5000), "TerminateAndWait waits for whole tree to exit");
                    Assert(job.QueryActiveProcessCount() == 0, "zero active processes after TerminateAndWait");
                    Assert(!IsProcessAlive(childPid), "child dead immediately after TerminateAndWait");
                    Assert(!IsProcessAlive(grandchildPid), "grandchild dead immediately after TerminateAndWait");
                }
            }

            // Both child and grandchild must be gone once the job closes.
            DateTime deadline = DateTime.UtcNow.AddSeconds(5);
            while (DateTime.UtcNow < deadline && (IsProcessAlive(childPid) || IsProcessAlive(grandchildPid)))
            {
                Thread.Sleep(50);
            }
            Assert(!IsProcessAlive(childPid), "child survived job close");
            Assert(!IsProcessAlive(grandchildPid), "grandchild survived job close");
        }

        private static void TestJobAssignmentFailure()
        {
            // Real Win32 AssignProcessToJobObject failure with an invalid handle throws Win32Exception.
            using (NativeMethods.ChildProcessJob job = new NativeMethods.ChildProcessJob())
            {
                AssertThrows<Win32Exception>(delegate
                {
                    job.AssignSuspended(IntPtr.Zero);
                }, "invalid process handle throws Win32Exception");
            }

            // Passing a disposed job to ChildProcess.Start aborts the suspended child before it runs.
            NativeMethods.ChildProcessJob disposedJob = new NativeMethods.ChildProcessJob();
            disposedJob.Dispose();

            string sentinel = Path.Combine(Path.GetTempPath(), "ac-never-runs-" + Guid.NewGuid().ToString("N") + ".txt");
            string cmdExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe");
            try
            {
                AssertThrows<InvalidOperationException>(delegate
                {
                    ChildProcess.Start(
                        "aborted-child",
                        cmdExe,
                        "/c echo ran > " + LauncherLogic.QuoteArg(sentinel),
                        null,
                        null,
                        disposedJob,
                        null);
                }, "disposed job aborts suspended child");

                // A job closed because AutoClipper is closing starts nothing at all.
                using (NativeMethods.ChildProcessJob closedJob = new NativeMethods.ChildProcessJob())
                {
                    closedJob.Close();
                    AssertThrows<OperationCanceledException>(delegate
                    {
                        ChildProcess.Start(
                            "late-child",
                            cmdExe,
                            "/c echo ran > " + LauncherLogic.QuoteArg(sentinel),
                            null,
                            null,
                            closedJob,
                            null);
                    }, "a closed job starts nothing");
                }
                Thread.Sleep(250);
                Assert(!File.Exists(sentinel), "suspended child must never run when job assignment fails");
            }
            finally
            {
                if (File.Exists(sentinel))
                {
                    try { File.Delete(sentinel); } catch { }
                }
            }
        }

        private static void TestWindowTrackingMinimizeAndClose()
        {
            int pid = Process.GetCurrentProcess().Id;
            using (Form testWindow = new Form())
            {
                testWindow.Text = "AutoClipper Window Tracking Test";
                testWindow.StartPosition = FormStartPosition.Manual;
                testWindow.Location = new Point(-2000, -2000);
                testWindow.Size = new Size(320, 240);
                testWindow.Show();
                Application.DoEvents();

                IntPtr expected = testWindow.Handle;
                IntPtr found = NativeMethods.FindAppWindowForProcess(pid, false);
                Assert(found == expected, "found visible top-level window");

                // Minimize: HWND remains valid and still matched by FindAppWindowForProcess.
                testWindow.WindowState = FormWindowState.Minimized;
                Application.DoEvents();
                Assert(NativeMethods.IsIconic(expected), "window is minimized");
                Assert(NativeMethods.IsWindow(expected), "minimized window still exists");
                Assert(NativeMethods.FindAppWindowForProcess(pid, false) == expected,
                    "minimized window still tracked");

                // Restore: still the same HWND.
                testWindow.WindowState = FormWindowState.Normal;
                Application.DoEvents();
                Assert(NativeMethods.IsWindow(expected), "restored window exists");
                Assert(!NativeMethods.IsIconic(expected), "restored window not iconic");

                // Close: HWND destroyed and no longer found.
                testWindow.Close();
                Application.DoEvents();
                Assert(!NativeMethods.IsWindow(expected), "closed window destroyed");
                Assert(NativeMethods.FindAppWindowForProcess(pid, false) == IntPtr.Zero,
                    "closed window no longer found");
            }
        }

        private static bool IsProcessAlive(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }
    }
}
