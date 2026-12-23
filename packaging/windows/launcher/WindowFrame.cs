using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// The app window without its title bar: the page reaches the window's top edge and draws the
    /// minimize, maximize and close buttons. Windows keeps the frame it always had on the other
    /// three sides, so snapping, the shadow, the rounded corners and maximizing stay Windows' own.
    /// </summary>
    internal static class WindowFrame
    {
        public const int WM_NCCALCSIZE = 0x0083;
        public const int WM_WINDOWPOSCHANGED = 0x0047;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int WM_SYSCOMMAND = 0x0112;
        private const int SC_MINIMIZE = 0xF020;
        private const int SC_MAXIMIZE = 0xF030;
        private const int SC_RESTORE = 0xF120;
        private const uint SWP_FRAME_ONLY = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020; // Keep size, place, order and focus.
        private const int SM_CYSIZEFRAME = 33;
        private const int SM_CXPADDEDBORDER = 92;
        private const uint ABM_GETAUTOHIDEBAREX = 0x0000000B;
        private const uint MONITOR_DEFAULTTONEAREST = 2;

        [StructLayout(LayoutKind.Sequential)]
        private struct APPBARDATA
        {
            public int cbSize;
            public IntPtr hWnd;
            public uint uCallbackMessage;
            public uint uEdge;
            public Win32.RECT rc;
            public IntPtr lParam;
        }

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsZoomed(IntPtr hwnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetricsForDpi(int index, uint dpi);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

        [DllImport("shell32.dll")]
        private static extern IntPtr SHAppBarMessage(uint message, ref APPBARDATA data);

        /// <summary>What Windows says; WinForms' WindowState isn't in step while it changes.</summary>
        public static bool IsMaximized(IntPtr hwnd)
        {
            return IsZoomed(hwnd);
        }

        /// <summary>See <see cref="IsMaximized"/>.</summary>
        public static bool IsMinimized(IntPtr hwnd)
        {
            return IsIconic(hwnd);
        }

        /// <summary>Have Windows ask for the frame again (<see cref="GiveTopToPage"/>).</summary>
        public static void Refresh(IntPtr hwnd)
        {
            Win32.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, SWP_FRAME_ONLY);
        }

        /// <summary>
        /// Windows has worked out the page's area for its own frame (WM_NCCALCSIZE); give it the
        /// title bar's part too. <paramref name="windowTop"/> is the window's own top edge.
        /// </summary>
        public static void GiveTopToPage(IntPtr hwnd, IntPtr lParam, int windowTop)
        {
            Win32.RECT page = (Win32.RECT)Marshal.PtrToStructure(lParam, typeof(Win32.RECT));
            page.Top = windowTop;
            if (IsZoomed(hwnd))
            {
                // A maximized window hangs over the screen's edges by its frame's thickness.
                page.Top += FrameThickness(hwnd);
                LeaveRoomForHiddenTaskbar(hwnd, ref page);
            }
            Marshal.StructureToPtr(page, lParam, false);
        }

        private static int FrameThickness(IntPtr hwnd)
        {
            try
            {
                uint dpi = (uint)Win32.WindowDpi(hwnd);
                if (dpi > 0)
                {
                    return GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                }
            }
            catch (EntryPointNotFoundException) { }
            return GetSystemMetrics(SM_CYSIZEFRAME) + GetSystemMetrics(SM_CXPADDEDBORDER);
        }

        /// <summary>
        /// A taskbar that hides itself comes back when the mouse reaches the screen's edge, so a
        /// maximized window leaves it a sliver there.
        /// </summary>
        private static void LeaveRoomForHiddenTaskbar(IntPtr hwnd, ref Win32.RECT page)
        {
            const int Sliver = 2;
            Win32.RECT screen;
            if (!Win32.TryScreen(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), out screen))
            {
                return;
            }
            if (HasHiddenTaskbar(0, screen)) page.Left = Math.Max(page.Left, screen.Left + Sliver);
            if (HasHiddenTaskbar(1, screen)) page.Top = Math.Max(page.Top, screen.Top + Sliver);
            if (HasHiddenTaskbar(2, screen)) page.Right = Math.Min(page.Right, screen.Right - Sliver);
            if (HasHiddenTaskbar(3, screen)) page.Bottom = Math.Min(page.Bottom, screen.Bottom - Sliver);
        }

        private static bool HasHiddenTaskbar(uint edge, Win32.RECT screen)
        {
            APPBARDATA data = new APPBARDATA();
            data.cbSize = Marshal.SizeOf(typeof(APPBARDATA));
            data.uEdge = edge;
            data.rc = screen;
            return SHAppBarMessage(ABM_GETAUTOHIDEBAREX, ref data) != IntPtr.Zero;
        }

        /// <summary>The window's buttons, through the same commands as Windows' own.</summary>
        public static void Do(Form window, string word)
        {
            switch (word)
            {
                case AppWindowLogic.MinimizeWord:
                    SendMessage(window.Handle, WM_SYSCOMMAND, new IntPtr(SC_MINIMIZE), IntPtr.Zero);
                    break;
                case AppWindowLogic.MaximizeWord:
                    SendMessage(
                        window.Handle,
                        WM_SYSCOMMAND,
                        new IntPtr(IsZoomed(window.Handle) ? SC_RESTORE : SC_MAXIMIZE),
                        IntPtr.Zero);
                    break;
                case AppWindowLogic.CloseWord:
                    window.Close();
                    break;
            }
        }

        /// <summary>
        /// Go on as if the mouse did this on the window's own frame (<paramref name="hit"/> is one
        /// of Windows' HT values): Windows then moves or resizes it.
        /// </summary>
        public static void Forward(Form window, int message, int hit)
        {
            if (message == WM_NCLBUTTONDOWN)
            {
                ReleaseCapture();
            }
            Point at = Cursor.Position;
            SendMessage(
                window.Handle, message, new IntPtr(hit), new IntPtr((at.Y << 16) | (at.X & 0xFFFF)));
        }
    }

    /// <summary>
    /// The window's top edge, to resize it by: the page covers Windows' own. It draws nothing.
    /// </summary>
    internal sealed class TopEdge : Control
    {
        private const int WM_NCHITTEST = 0x0084;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int WM_NCLBUTTONDBLCLK = 0x00A3;
        private const int WS_EX_TRANSPARENT = 0x00000020;

        private readonly Form _window;

        public TopEdge(Form window)
        {
            _window = window;
            TabStop = false;
            SetStyle(ControlStyles.Opaque | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint, true);
            SetStyle(ControlStyles.Selectable, false);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams p = base.CreateParams;
                p.ExStyle |= WS_EX_TRANSPARENT;
                return p;
            }
        }

        protected override void OnPaint(PaintEventArgs e) { }

        protected override void OnPaintBackground(PaintEventArgs e) { }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_NCHITTEST)
            {
                int x = PointToClient(new Point((short)((long)m.LParam & 0xFFFF), 0)).X;
                m.Result = new IntPtr(AppWindowLogic.TopEdgeHit(x, Width, Height * 3));
                return;
            }
            if (m.Msg == WM_NCLBUTTONDOWN || m.Msg == WM_NCLBUTTONDBLCLK)
            {
                WindowFrame.Forward(_window, m.Msg, (int)(long)m.WParam);
                return;
            }
            base.WndProc(ref m);
        }
    }

    /// <summary>
    /// The window's top row while its page can't draw one: before the app shows, and on a page
    /// that didn't load or crashed. It looks like the page's (web/src/components/window).
    /// </summary>
    internal sealed class StandInBar : Control
    {
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int WM_NCLBUTTONDBLCLK = 0x00A3;
        private const int WM_NCRBUTTONUP = 0x00A5;
        private const int HTCAPTION = 2;

        private readonly Form _window;
        private readonly BarButton[] _buttons;

        public StandInBar(Form window, Color canvas)
        {
            _window = window;
            BackColor = canvas;
            TabStop = false;
            _buttons = new BarButton[]
            {
                new BarButton(window, AppWindowLogic.MinimizeWord, "Minimize"),
                new BarButton(window, AppWindowLogic.MaximizeWord, "Maximize"),
                new BarButton(window, AppWindowLogic.CloseWord, "Close")
            };
            Controls.AddRange(_buttons);
        }

        protected override void OnLayout(LayoutEventArgs e)
        {
            base.OnLayout(e);
            int width = (int)Math.Round(Height * 46 / 32.0);
            for (int i = 0; i < _buttons.Length; i++)
            {
                _buttons[i].SetBounds(Width - (_buttons.Length - i) * width, 0, width, Height);
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                WindowFrame.Forward(_window, e.Clicks == 2 ? WM_NCLBUTTONDBLCLK : WM_NCLBUTTONDOWN, HTCAPTION);
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button == MouseButtons.Right)
            {
                WindowFrame.Forward(_window, WM_NCRBUTTONUP, HTCAPTION);
            }
        }

        private sealed class BarButton : Button
        {
            private readonly Form _window;
            private readonly string _word;
            private bool _over;

            public BarButton(Form window, string word, string name)
            {
                _window = window;
                _word = word;
                AccessibleName = name;
                TabStop = false;
                SetStyle(ControlStyles.Selectable, false);
            }

            protected override void OnClick(EventArgs e)
            {
                base.OnClick(e);
                WindowFrame.Do(_window, _word);
            }

            protected override void OnMouseEnter(EventArgs e)
            {
                _over = true;
                base.OnMouseEnter(e);
                Invalidate();
            }

            protected override void OnMouseLeave(EventArgs e)
            {
                _over = false;
                base.OnMouseLeave(e);
                Invalidate();
            }

            protected override void OnPaint(PaintEventArgs e)
            {
                Graphics g = e.Graphics;
                bool close = _word == AppWindowLogic.CloseWord;
                g.Clear(!_over ? Parent.BackColor : close ? Color.FromArgb(196, 43, 28) : Color.FromArgb(36, 36, 38));
                float unit = Height / 32f;
                g.TranslateTransform((Width - 10 * unit) / 2, (Height - 10 * unit) / 2);
                g.ScaleTransform(unit, unit);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (Pen pen = new Pen(Color.FromArgb(250, 250, 250), 1f))
                {
                    if (close)
                    {
                        g.DrawLine(pen, 0.4f, 0.4f, 9.6f, 9.6f);
                        g.DrawLine(pen, 9.6f, 0.4f, 0.4f, 9.6f);
                    }
                    else if (_word == AppWindowLogic.MinimizeWord)
                    {
                        g.DrawLine(pen, 0f, 5.5f, 10f, 5.5f);
                    }
                    else if (_window.WindowState == FormWindowState.Maximized)
                    {
                        g.DrawRectangle(pen, 0.5f, 2.5f, 7f, 7f);
                        g.DrawLines(pen, new PointF[] { new PointF(2.5f, 0.5f), new PointF(9.5f, 0.5f), new PointF(9.5f, 7.5f) });
                    }
                    else
                    {
                        g.DrawRectangle(pen, 0.5f, 0.5f, 9f, 9f);
                    }
                }
            }
        }
    }
}
