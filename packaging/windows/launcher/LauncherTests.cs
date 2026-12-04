using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace AutoClipper.Launcher
{
    public static class LauncherTests
    {
        private static int _passed = 0;
        private static int _failed = 0;

        public static int Main()
        {
            Run("ParseArguments defaults", TestParseArgumentsDefaults);
            Run("ParseArguments overrides", TestParseArgumentsOverrides);
            Run("ParseArguments rejects invalid", TestParseArgumentsInvalid);
            Run("ComputeInstanceKey normalization", TestComputeInstanceKey);
            Run("PickAvailablePort skips busy port", TestPickAvailablePort);
            Run("EnsureUserEnvFile creates and preserves salt", TestEnsureUserEnvFile);
            Run("ComputeEnvironmentStamp detects lock changes", TestEnvironmentStamp);
            Run("ParseUvOutputLine advances progress", TestParseUvOutputLine);
            Run("BuildBrowserLaunch app mode and fallback", TestBuildBrowserLaunch);
            Run("QuoteArg handles spaces and quotes", TestQuoteArg);
            Run("TranslateFriendlyError avoids stack traces", TestTranslateFriendlyError);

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
            Assert(opts.WebPort == 3000, "default web port");
            Assert(opts.ApiPort == 8000, "default api port");
            Assert(!opts.Mock, "default pipeline mode");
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
                "--mock",
                "--strict-ports",
                "--no-browser"
            };
            LaunchOptions opts = LauncherLogic.ParseArguments(args, @"C:\Users\Test\AppData\Local", null);
            Assert(opts.WebPort == 3810, "web port override");
            Assert(opts.ApiPort == 3811, "api port override");
            Assert(opts.Mock, "mock flag");
            Assert(opts.StrictPorts, "strict ports flag");
            Assert(opts.NoBrowser, "no-browser flag");
            Assert(opts.CustomDataDir, "custom data dir");
            Assert(string.Equals(opts.DataDir, @"C:\Temp\CustomData", StringComparison.OrdinalIgnoreCase), "data dir value");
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
                int fallback = LauncherLogic.PickAvailablePort(busyPort, -1, false);
                Assert(fallback != busyPort && fallback > 0, "picked free fallback port");
                AssertThrows<InvalidOperationException>(delegate
                {
                    LauncherLogic.PickAvailablePort(busyPort, -1, true);
                }, "strict mode throws when port is busy");
            }
            finally
            {
                blocker.Stop();
            }
        }

        private static void TestEnsureUserEnvFile()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-launcher-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                string template = Path.Combine(dir, ".env.example");
                string envFile = Path.Combine(dir, ".env");
                File.WriteAllText(
                    template,
                    "TWITCH_CLIENT_ID=\nTWITCH_CLIENT_SECRET=\nAUTOCLIPPER_CHAT_HASH_SALT=\n",
                    new UTF8Encoding(false));

                LauncherLogic.EnsureUserEnvFile(envFile, template);
                string salt1 = LauncherLogic.GetEnvValue(envFile, "AUTOCLIPPER_CHAT_HASH_SALT");
                Assert(salt1.Length == 64, "generated 64-char hex salt");

                // Add a user key and re-run: both user key and salt must be preserved.
                LauncherLogic.SetEnvValue(envFile, "TWITCH_CLIENT_ID", "my-client-id");
                LauncherLogic.EnsureUserEnvFile(envFile, template);
                string salt2 = LauncherLogic.GetEnvValue(envFile, "AUTOCLIPPER_CHAT_HASH_SALT");
                string clientId = LauncherLogic.GetEnvValue(envFile, "TWITCH_CLIENT_ID");
                Assert(salt1 == salt2, "existing salt preserved");
                Assert(clientId == "my-client-id", "existing client id preserved");

                byte[] raw = File.ReadAllBytes(envFile);
                Assert(!(raw.Length >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF), "no UTF-8 BOM");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestEnvironmentStamp()
        {
            string dir = Path.Combine(Path.GetTempPath(), "ac-stamp-test-" + Guid.NewGuid().ToString("N"));
            string appDir = Path.Combine(dir, "app");
            string venvScripts = Path.Combine(dir, ".venv", "Scripts");
            Directory.CreateDirectory(appDir);
            Directory.CreateDirectory(venvScripts);
            try
            {
                File.WriteAllText(Path.Combine(appDir, "pyproject.toml"), "name='autoclipper'\n");
                File.WriteAllText(Path.Combine(appDir, "uv.lock"), "version=1\n");
                File.WriteAllText(Path.Combine(appDir, ".python-version"), "3.12\n");

                Assert(!LauncherLogic.IsEnvironmentReady(dir, appDir, "1"), "not ready without exe and stamp");

                File.WriteAllText(Path.Combine(venvScripts, "autoclipper.exe"), "stub");
                string stamp1 = LauncherLogic.ComputeEnvironmentStamp(appDir, "1");
                File.WriteAllText(Path.Combine(dir, ".venv", ".autoclipper-stamp"), stamp1 + "\n");
                Assert(LauncherLogic.IsEnvironmentReady(dir, appDir, "1"), "ready when exe and stamp match");

                // Changing uv.lock invalidates the stamp so upgrades re-sync automatically.
                File.WriteAllText(Path.Combine(appDir, "uv.lock"), "version=2\n");
                Assert(!LauncherLogic.IsEnvironmentReady(dir, appDir, "1"), "lock change invalidates stamp");
            }
            finally
            {
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        private static void TestParseUvOutputLine()
        {
            SetupProgressUpdate u1 = LauncherLogic.ParseUvOutputLine("Downloading cpython-3.12.10-windows-x86_64", 8);
            Assert(u1 != null && u1.Percent >= 14, "python download progress");

            SetupProgressUpdate u2 = LauncherLogic.ParseUvOutputLine("Resolved 121 packages in 12ms", u1.Percent);
            Assert(u2 != null && u2.Percent >= 30 && u2.StatusText.Contains("121"), "resolved count");

            SetupProgressUpdate u3 = LauncherLogic.ParseUvOutputLine("Downloading numpy (12.3 MiB)", u2.Percent);
            Assert(u3 != null && u3.Percent > u2.Percent && u3.StatusText.Contains("numpy"), "named package download");

            SetupProgressUpdate u4 = LauncherLogic.ParseUvOutputLine("Installed 67 packages in 8.4s", u3.Percent);
            Assert(u4 != null && u4.Percent >= 85 && u4.StatusText.Contains("67"), "installed count");
        }

        private static void TestBuildBrowserLaunch()
        {
            string tempExe = Path.Combine(Path.GetTempPath(), "ac-fake-browser-" + Guid.NewGuid().ToString("N") + ".exe");
            File.WriteAllText(tempExe, "stub");
            try
            {
                BrowserLaunch appMode = LauncherLogic.BuildBrowserLaunch(
                    "http://127.0.0.1:3810",
                    @"C:\Users\Test User\AppData\Local\AutoClipper\edge-profile",
                    tempExe);
                Assert(appMode.IsAppMode, "explicit browser uses app mode");
                Assert(appMode.Arguments.Contains("--app=http://127.0.0.1:3810"), "app flag");
                Assert(appMode.Arguments.Contains("--user-data-dir=\"C:\\Users\\Test User\\AppData\\Local\\AutoClipper\\edge-profile\""), "quoted profile dir");

                BrowserLaunch fallback = LauncherLogic.BuildBrowserLaunch(
                    "http://127.0.0.1:3810",
                    @"C:\Profile",
                    @"C:\DoesNotExist\nope.exe");
                Assert(!fallback.IsAppMode, "missing explicit browser falls back");
                Assert(fallback.ExecutablePath == "http://127.0.0.1:3810", "fallback launches URL");
            }
            finally
            {
                try { File.Delete(tempExe); } catch { }
            }
        }

        private static void TestQuoteArg()
        {
            Assert(LauncherLogic.QuoteArg("simple") == "simple", "plain arg unquoted");
            Assert(LauncherLogic.QuoteArg(@"C:\Program Files\AutoClipper") == "\"C:\\Program Files\\AutoClipper\"", "spaces quoted");
            Assert(LauncherLogic.QuoteArg("") == "\"\"", "empty arg quoted");
        }

        private static void TestTranslateFriendlyError()
        {
            string netErr = LauncherLogic.TranslateFriendlyError(
                "setup",
                "error: Failed to download `numpy`: dns error: no such host",
                @"C:\Users\Test\AppData\Local\AutoClipper\logs\setup.log");
            Assert(netErr.Contains("internet connection"), "friendly network message");
            Assert(netErr.Contains("setup.log"), "includes log path");
            Assert(!netErr.Contains("dns error"), "hides raw technical trace");
        }
    }
}
