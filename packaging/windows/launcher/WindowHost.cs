using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// AutoClipper's own main window, loaded from AutoClipper.Window.dll (built against the
    /// WebView2 SDK). The launcher itself never references WebView2, so a missing DLL, a broken
    /// SDK file or a missing WebView2 runtime only means falling back to the browser's app window.
    /// </summary>
    internal sealed class WindowHost
    {
        public const string AssemblyFileName = "AutoClipper.Window.dll";
        private const string HostTypeName = "AutoClipper.Launcher.AppWindowHost";

        private readonly Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form> _createWindow;
        private readonly Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Action<string>, Form> _createSetupWindow;
        private readonly Action<string, Action<string>> _runEarly;
        private readonly Action _stopEarly;

        private WindowHost(
            Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form> createWindow,
            Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Action<string>, Form> createSetupWindow,
            Action<string, Action<string>> runEarly,
            Action stopEarly)
        {
            _createWindow = createWindow;
            _createSetupWindow = createSetupWindow;
            _runEarly = runEarly;
            _stopEarly = stopEarly;
        }

        /// <summary>
        /// Start WebView2 before the window exists, on this STA thread, until
        /// <see cref="StopEarly"/> or the window has its own view (then this returns).
        /// </summary>
        public void RunEarly(string userDataDir, Action<string> log)
        {
            _runEarly(userDataDir, log);
        }

        public void StopEarly()
        {
            _stopEarly();
        }

        /// <summary>
        /// The window host next to AutoClipper.exe when it loads and the WebView2 runtime is
        /// installed; otherwise null, with the reason in <paramref name="reason"/>.
        /// </summary>
        public static WindowHost TryLoad(string installDir, out string runtimeVersion, out string reason)
        {
            runtimeVersion = null;
            reason = null;
            string path = Path.Combine(installDir, AssemblyFileName);
            if (!File.Exists(path))
            {
                reason = AssemblyFileName + " isn't installed";
                return null;
            }
            try
            {
                Assembly assembly = Assembly.LoadFrom(path);
                Type host = assembly.GetType(HostTypeName, true);
                Func<string> version = (Func<string>)Delegate.CreateDelegate(
                    typeof(Func<string>), host.GetMethod("RuntimeVersion", BindingFlags.Public | BindingFlags.Static));
                Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form> create =
                    (Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form>)Delegate.CreateDelegate(
                        typeof(Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form>),
                        host.GetMethod("CreateWindow", BindingFlags.Public | BindingFlags.Static));
                Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Action<string>, Form> createSetup =
                    (Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Action<string>, Form>)Delegate.CreateDelegate(
                        typeof(Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Action<string>, Form>),
                        host.GetMethod("CreateSetupWindow", BindingFlags.Public | BindingFlags.Static));
                Action<string, Action<string>> runEarly = (Action<string, Action<string>>)Delegate.CreateDelegate(
                    typeof(Action<string, Action<string>>),
                    host.GetMethod("RunEarly", BindingFlags.Public | BindingFlags.Static));
                Action stopEarly = (Action)Delegate.CreateDelegate(
                    typeof(Action), host.GetMethod("StopEarly", BindingFlags.Public | BindingFlags.Static));
                runtimeVersion = version();
                if (string.IsNullOrEmpty(runtimeVersion))
                {
                    reason = "the WebView2 runtime isn't installed";
                    return null;
                }
                return new WindowHost(create, createSetup, runEarly, stopEarly);
            }
            catch (Exception ex)
            {
                Exception inner = ex is TargetInvocationException && ex.InnerException != null ? ex.InnerException : ex;
                reason = AssemblyFileName + " didn't load: " + inner.GetType().Name + ": " + inner.Message;
                return null;
            }
        }

        public Form CreateWindow(
            string url,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed)
        {
            return _createWindow(url, userDataDir, placementPath, icon, serverStopped, log, initFailed);
        }

        /// <summary>
        /// The same window starting on the setup page; it is also an <see cref="ISetupWindow"/>.
        /// <paramref name="onWord"/> gets what the page says, on the window's thread.
        /// </summary>
        public Form CreateSetupWindow(
            string setupPageUrl,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed,
            Action<string> onWord)
        {
            return _createSetupWindow(setupPageUrl, userDataDir, placementPath, icon, serverStopped, log, initFailed, onWord);
        }
    }
}
