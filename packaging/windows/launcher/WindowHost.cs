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

        private WindowHost(
            Func<string, string, string, Icon, Func<bool>, Action<string>, Action<string>, Form> createWindow)
        {
            _createWindow = createWindow;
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
                runtimeVersion = version();
                if (string.IsNullOrEmpty(runtimeVersion))
                {
                    reason = "the WebView2 runtime isn't installed";
                    return null;
                }
                return new WindowHost(create);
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
    }
}
