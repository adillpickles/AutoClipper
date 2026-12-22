using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    internal static class Theme
    {
        public static readonly Color Background = Color.FromArgb(14, 14, 16);
        public static readonly Color Surface = Color.FromArgb(24, 24, 27);
        public static readonly Color Control = Color.FromArgb(39, 39, 42);
        public static readonly Color ControlHover = Color.FromArgb(52, 52, 56);
        public static readonly Color Border = Color.FromArgb(63, 63, 70);
        public static readonly Color Ink = Color.FromArgb(244, 244, 245);
        public static readonly Color InkSecondary = Color.FromArgb(161, 161, 170);
        public static readonly Color Accent = Color.FromArgb(167, 139, 250);
        public static readonly Color Failed = Color.FromArgb(248, 113, 113);
        public static readonly Color Primary = Color.FromArgb(250, 250, 250);
        public static readonly Color PrimaryHover = Color.FromArgb(228, 228, 231);
        public static readonly Color PrimaryInk = Color.FromArgb(14, 14, 16);

        public static GraphicsPath Pill(RectangleF bounds)
        {
            GraphicsPath path = new GraphicsPath();
            float d = Math.Min(bounds.Height, bounds.Width);
            if (d <= 0)
            {
                return path;
            }
            path.AddArc(bounds.X, bounds.Y, d, d, 90, 180);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 180);
            path.CloseFigure();
            return path;
        }

        public static GraphicsPath Rounded(RectangleF bounds, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(bounds.Width, bounds.Height));
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    /// <summary>A rounded (pill) progress bar in the app's accent color.</summary>
    internal sealed class AccentProgressBar : Control
    {
        private int _value = 0;

        public AccentProgressBar()
        {
            SetStyle(
                ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer,
                true);
            Height = 8;
        }

        public int Value
        {
            get { return _value; }
            set
            {
                int clamped = Math.Max(0, Math.Min(100, value));
                if (_value != clamped)
                {
                    _value = clamped;
                    Invalidate();
                }
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Parent != null ? Parent.BackColor : Theme.Background);
            RectangleF bounds = new RectangleF(0, 0, Width - 1, Height - 1);
            using (GraphicsPath track = Theme.Pill(bounds))
            using (SolidBrush trackBrush = new SolidBrush(Theme.Control))
            {
                g.FillPath(trackBrush, track);
            }
            if (_value > 0 && bounds.Width > 0)
            {
                float fillWidth = Math.Max(bounds.Height, bounds.Width * (_value / 100f));
                using (GraphicsPath fill = Theme.Pill(new RectangleF(0, 0, Math.Min(bounds.Width, fillWidth), bounds.Height)))
                using (SolidBrush bar = new SolidBrush(Theme.Accent))
                {
                    g.FillPath(bar, fill);
                }
            }
        }
    }

    /// <summary>A pill button like the app's: white for the one primary action, dark otherwise.</summary>
    internal sealed class PillButton : Button
    {
        private bool _hover;
        private bool _primary;

        public PillButton(string text, bool primary)
        {
            SetStyle(
                ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer,
                true);
            Text = text;
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
            Cursor = Cursors.Hand;
            Height = 34;
            Primary = primary;
        }

        public bool Primary
        {
            get { return _primary; }
            set
            {
                _primary = value;
                Font = new Font("Segoe UI", 9.5f, value ? FontStyle.Bold : FontStyle.Regular);
                Invalidate();
            }
        }

        /// <summary>Width that fits the label with the app's button padding.</summary>
        public void FitWidth()
        {
            Size text = TextRenderer.MeasureText(Text, Font);
            Width = Math.Max(84, text.Width + 36);
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            _hover = true;
            Invalidate();
            base.OnMouseEnter(e);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            _hover = false;
            Invalidate();
            base.OnMouseLeave(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Parent != null ? Parent.BackColor : Theme.Background);
            RectangleF bounds = new RectangleF(0.5f, 0.5f, Width - 2, Height - 2);
            Color fill = _primary
                ? (_hover ? Theme.PrimaryHover : Theme.Primary)
                : (_hover ? Theme.ControlHover : Theme.Control);
            if (!Enabled)
            {
                fill = Theme.Control;
            }
            using (GraphicsPath path = Theme.Pill(bounds))
            {
                using (SolidBrush brush = new SolidBrush(fill))
                {
                    g.FillPath(brush, path);
                }
                if (!_primary)
                {
                    using (Pen border = new Pen(Theme.Border))
                    {
                        g.DrawPath(border, path);
                    }
                }
                if (Focused && ShowFocusCues)
                {
                    using (Pen ring = new Pen(Theme.Accent, 2f))
                    {
                        g.DrawPath(ring, path);
                    }
                }
            }
            Color ink = !Enabled ? Theme.InkSecondary : (_primary ? Theme.PrimaryInk : Theme.Ink);
            TextRenderer.DrawText(
                g,
                Text,
                Font,
                new Rectangle(0, 0, Width, Height),
                ink,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }
    }

    internal sealed class SetupForm : Form
    {
        private const int Margin_ = 24;
        private const int ContentWidth = 412;

        private readonly Label _titleLabel;
        private readonly Label _statusLabel;
        private readonly Label _percentLabel;
        private readonly AccentProgressBar _progressBar;
        private readonly PillButton _cancelButton;
        private readonly PillButton _openLogsButton;
        private readonly PillButton _copyButton;
        private readonly PillButton _repairButton;
        private readonly Panel _errorPanel;
        private readonly TextBox _errorBox;
        private readonly Action _onCancel;
        private string _logFolder;
        private string _details;
        private bool _inErrorState;
        private Action _onRepair;

        protected override bool ShowWithoutActivation
        {
            get { return LauncherLogic.Quiet || base.ShowWithoutActivation; }
        }

        public SetupForm(string heading, string initialStatus, Icon appIcon, Action onCancel)
        {
            _onCancel = onCancel;
            Text = "AutoClipper";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            if (LauncherLogic.Quiet)
            {
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                Location = new Point(-32000, -32000);
            }
            ClientSize = new Size(460, 180);
            BackColor = Theme.Background;
            ForeColor = Theme.Ink;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            if (appIcon != null)
            {
                Icon = appIcon;
            }

            _titleLabel = new Label();
            _titleLabel.Text = heading;
            _titleLabel.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            _titleLabel.ForeColor = Theme.Primary;
            // Tall enough for the heading at 150% scaling.
            _titleLabel.TextAlign = ContentAlignment.MiddleLeft;
            _titleLabel.Location = new Point(Margin_, 15);
            _titleLabel.Size = new Size(ContentWidth, 42);
            Controls.Add(_titleLabel);

            _statusLabel = new Label();
            _statusLabel.Text = initialStatus;
            _statusLabel.ForeColor = Theme.InkSecondary;
            _statusLabel.Location = new Point(Margin_, 58);
            _statusLabel.Size = new Size(356, 28);
            _statusLabel.AutoEllipsis = true;
            Controls.Add(_statusLabel);

            _percentLabel = new Label();
            _percentLabel.Text = "0%";
            _percentLabel.ForeColor = Theme.Accent;
            _percentLabel.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            _percentLabel.TextAlign = ContentAlignment.TopRight;
            _percentLabel.Location = new Point(Margin_ + ContentWidth - 56, 58);
            _percentLabel.Size = new Size(56, 22);
            Controls.Add(_percentLabel);

            _progressBar = new AccentProgressBar();
            _progressBar.Location = new Point(Margin_, 88);
            _progressBar.Size = new Size(ContentWidth, 8);
            Controls.Add(_progressBar);

            // The error text sits in a dark rounded card; the text box inside has no border and
            // shows a (dark) scrollbar only when the message doesn't fit.
            _errorPanel = new Panel();
            _errorPanel.BackColor = Theme.Background;
            _errorPanel.Location = new Point(Margin_, 60);
            _errorPanel.Size = new Size(ContentWidth, 116);
            _errorPanel.Visible = false;
            _errorPanel.Paint += delegate(object sender, PaintEventArgs e)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (GraphicsPath card = Theme.Rounded(new RectangleF(0, 0, _errorPanel.Width - 1, _errorPanel.Height - 1), 10))
                using (SolidBrush brush = new SolidBrush(Theme.Surface))
                using (Pen border = new Pen(Theme.Control))
                {
                    e.Graphics.FillPath(brush, card);
                    e.Graphics.DrawPath(border, card);
                }
            };
            Controls.Add(_errorPanel);

            _errorBox = new TextBox();
            _errorBox.Multiline = true;
            _errorBox.ReadOnly = true;
            _errorBox.BorderStyle = BorderStyle.None;
            _errorBox.BackColor = Theme.Surface;
            _errorBox.ForeColor = Color.FromArgb(228, 228, 231);
            _errorBox.Location = new Point(12, 10);
            _errorBox.Size = new Size(ContentWidth - 20, 116 - 20);
            _errorBox.ScrollBars = ScrollBars.None;
            _errorBox.TabStop = false;
            _errorBox.HandleCreated += delegate { NativeMethods.TryUseDarkScrollbars(_errorBox.Handle); };
            _errorPanel.Controls.Add(_errorBox);

            _openLogsButton = new PillButton("Open logs", false);
            _openLogsButton.FitWidth();
            _openLogsButton.Location = new Point(Margin_, 192);
            _openLogsButton.Visible = false;
            _openLogsButton.Click += delegate { OpenFolder(_logFolder); };
            Controls.Add(_openLogsButton);

            _copyButton = new PillButton("Copy details", false);
            _copyButton.FitWidth();
            _copyButton.Visible = false;
            _copyButton.Click += delegate
            {
                if (TryCopy(_details))
                {
                    _copyButton.Text = "Copied";
                }
            };
            Controls.Add(_copyButton);

            _repairButton = new PillButton("Repair", true);
            _repairButton.Visible = false;
            _repairButton.Click += delegate
            {
                Action repair = _onRepair;
                if (repair != null)
                {
                    repair();
                }
                Close();
            };
            Controls.Add(_repairButton);

            _cancelButton = new PillButton("Cancel", false);
            _cancelButton.FitWidth();
            _cancelButton.Location = new Point(Margin_ + ContentWidth - _cancelButton.Width, 124);
            _cancelButton.Click += delegate
            {
                if (_inErrorState)
                {
                    Close();
                }
                else
                {
                    _cancelButton.Enabled = false;
                    _statusLabel.Text = "Stopping...";
                    if (_onCancel != null)
                    {
                        _onCancel();
                    }
                }
            };
            Controls.Add(_cancelButton);

            HandleCreated += delegate
            {
                NativeMethods.TryEnableDarkTitleBar(Handle);
            };

            FormClosing += delegate(object sender, FormClosingEventArgs e)
            {
                if (!_inErrorState && e.CloseReason == CloseReason.UserClosing && _onCancel != null)
                {
                    _onCancel();
                }
            };
        }

        /// <summary>Show a folder in Explorer, if it's there.</summary>
        internal static void OpenFolder(string folder)
        {
            if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder))
            {
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", LauncherLogic.QuoteArg(folder)) { UseShellExecute = true });
            }
            catch
            {
                // Ignore Explorer failures.
            }
        }

        /// <summary>Put text on the clipboard. False while another program holds it: the button can be clicked again.</summary>
        internal static bool TryCopy(string text)
        {
            try
            {
                Clipboard.SetDataObject(text, true, 5, 100);
                return true;
            }
            catch (System.Runtime.InteropServices.ExternalException)
            {
                return false;
            }
        }

        internal static string WindowsLines(string text)
        {
            return text != null ? text.Replace("\r\n", "\n").Replace("\n", "\r\n") : null;
        }

        public void SetProgressSafe(int percent, string statusText, string heading)
        {
            if (IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(delegate { SetProgressSafe(percent, statusText, heading); })); }
                catch { }
                return;
            }
            if (_inErrorState)
            {
                return;
            }
            if (!string.IsNullOrEmpty(heading))
            {
                _titleLabel.Text = heading;
            }
            if (!string.IsNullOrEmpty(statusText))
            {
                _statusLabel.Text = statusText;
            }
            int clamped = Math.Max(0, Math.Min(100, percent));
            _progressBar.Value = clamped;
            _percentLabel.Text = clamped.ToString() + "%";
        }

        /// <summary>
        /// Show a readable error. With <paramref name="onRepair"/>, a primary button labelled
        /// <paramref name="actionLabel"/> ("Try again" or "Repair") reruns setup. With
        /// <paramref name="details"/>, <b>Copy details</b> puts that text on the clipboard.
        /// </summary>
        public void ShowErrorSafe(
            string heading, string readableMessage, string details, string logPath, Action onRepair, string actionLabel)
        {
            if (IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { Invoke(new Action(delegate { ShowErrorSafe(heading, readableMessage, details, logPath, onRepair, actionLabel); })); }
                catch { }
                return;
            }
            _inErrorState = true;
            _onRepair = onRepair;
            _details = WindowsLines(details);
            _logFolder = !string.IsNullOrEmpty(logPath) ? Path.GetDirectoryName(logPath) : null;

            // Buttons, left to right: help (logs, details), then Close and the action. Their labels
            // grow with Windows' text scaling, so the window grows to fit them.
            bool hasAction = onRepair != null;
            bool hasLogs = !string.IsNullOrEmpty(_logFolder) && Directory.Exists(_logFolder);
            _repairButton.Text = string.IsNullOrEmpty(actionLabel) ? "Repair" : actionLabel;
            _repairButton.FitWidth();
            _cancelButton.Text = "Close";
            _cancelButton.Primary = !hasAction;
            _cancelButton.FitWidth();
            int buttonsWidth = _cancelButton.Width
                + (hasAction ? _repairButton.Width + 8 : 0)
                + (hasLogs ? _openLogsButton.Width + 8 : 0)
                + (_details != null ? _copyButton.Width + 8 : 0);
            int contentWidth = Math.Max(ContentWidth, buttonsWidth + 16);
            ClientSize = new Size(contentWidth + 2 * Margin_, 246);
            _titleLabel.Width = contentWidth;
            _errorPanel.Width = contentWidth;
            _errorBox.Width = contentWidth - 20;
            _titleLabel.Text = heading;
            _titleLabel.ForeColor = Theme.Failed;
            _statusLabel.Visible = false;
            _percentLabel.Visible = false;
            _progressBar.Visible = false;

            _errorBox.Text = (readableMessage ?? string.Empty).Replace("\r\n", "\n").Replace("\n", "\r\n");
            Size needed = TextRenderer.MeasureText(
                _errorBox.Text,
                _errorBox.Font,
                new Size(_errorBox.Width - 4, int.MaxValue),
                TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
            _errorBox.ScrollBars = needed.Height > _errorBox.Height ? ScrollBars.Vertical : ScrollBars.None;
            _errorPanel.Visible = true;
            _errorBox.SelectionStart = 0;
            _errorBox.SelectionLength = 0;

            const int buttonsY = 194;
            int right = Margin_ + contentWidth;
            if (hasAction)
            {
                _repairButton.Location = new Point(right - _repairButton.Width, buttonsY);
                right = _repairButton.Left - 8;
            }
            _repairButton.Visible = hasAction;

            // One primary button: the action when there is one, otherwise Close.
            _cancelButton.Enabled = true;
            _cancelButton.Location = new Point(right - _cancelButton.Width, buttonsY);

            _openLogsButton.Location = new Point(Margin_, buttonsY);
            _openLogsButton.Visible = hasLogs;
            _copyButton.Location = new Point(hasLogs ? _openLogsButton.Right + 8 : Margin_, buttonsY);
            _copyButton.Visible = _details != null;
            AcceptButton = hasAction ? (IButtonControl)_repairButton : _cancelButton;
            (hasAction ? (Control)_repairButton : _cancelButton).Focus();
            BringToFrontSafe();
        }

        public void BringToFrontSafe()
        {
            if (LauncherLogic.Quiet || IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(BringToFrontSafe)); }
                catch { }
                return;
            }
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            Show();
            Activate();
            NativeMethods.FocusWindow(Handle);
        }

        /// <summary>Ask a yes/no question over this window from any thread.</summary>
        public bool AskYesNoSafe(string question)
        {
            if (IsDisposed)
            {
                return false;
            }
            if (InvokeRequired)
            {
                bool answer = false;
                try { Invoke(new Action(delegate { answer = AskYesNoSafe(question); })); }
                catch { }
                return answer;
            }
            return MessageBox.Show(this, question, "AutoClipper", MessageBoxButtons.YesNo, MessageBoxIcon.Warning)
                == DialogResult.Yes;
        }

        public void CloseSafe()
        {
            if (IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(CloseSafe)); }
                catch { }
                return;
            }
            _inErrorState = true;
            Close();
        }
    }

    /// <summary>
    /// Shown only when neither Edge nor Chrome is installed and AutoClipper fell back to the
    /// user's default browser, giving them one clean window to reopen or stop the local servers.
    /// </summary>
    internal sealed class FallbackControlForm : Form
    {
        private readonly Timer _healthTimer;
        private string _failedServer;

        /// <summary>The server ("backend" or "web") that stopped while this window was open, if any.</summary>
        public string FailedServer { get { return _failedServer; } }

        protected override bool ShowWithoutActivation
        {
            get { return LauncherLogic.Quiet || base.ShowWithoutActivation; }
        }

        public FallbackControlForm(Action openBrowser, Icon appIcon, Func<string> failedServer)
        {
            Text = "AutoClipper";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            if (LauncherLogic.Quiet)
            {
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                Location = new Point(-32000, -32000);
            }
            ClientSize = new Size(420, 172);
            BackColor = Color.FromArgb(14, 14, 16);
            ForeColor = Color.FromArgb(244, 244, 245);
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            if (appIcon != null)
            {
                Icon = appIcon;
            }

            Label heading = new Label();
            heading.Text = "AutoClipper is running";
            heading.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            heading.Location = new Point(22, 20);
            heading.Size = new Size(356, 26);
            Controls.Add(heading);

            Label sub = new Label();
            sub.Text = "AutoClipper opened in your browser. Closing the browser tab doesn't stop it: "
                + "use Quit AutoClipper (or close this window) when you're done.";
            sub.ForeColor = Color.FromArgb(161, 161, 170);
            sub.Location = new Point(22, 52);
            sub.Size = new Size(376, 54);
            Controls.Add(sub);

            PillButton openBtn = new PillButton("Open AutoClipper", true);
            openBtn.FitWidth();
            openBtn.Location = new Point(22, 116);
            openBtn.Click += delegate
            {
                try { openBrowser(); }
                catch { }
            };
            Controls.Add(openBtn);

            PillButton quitBtn = new PillButton("Quit AutoClipper", false);
            quitBtn.FitWidth();
            quitBtn.Location = new Point(398 - quitBtn.Width, 116);
            quitBtn.Click += delegate { Close(); };
            Controls.Add(quitBtn);

            // A server that stops ends this window, so it never claims AutoClipper is running.
            _healthTimer = new Timer();
            _healthTimer.Interval = 500;
            _healthTimer.Tick += delegate
            {
                string failed = failedServer();
                if (failed != null)
                {
                    _healthTimer.Stop();
                    _failedServer = failed;
                    Close();
                }
            };
            _healthTimer.Start();
            FormClosed += delegate { _healthTimer.Stop(); _healthTimer.Dispose(); };

            HandleCreated += delegate
            {
                NativeMethods.TryEnableDarkTitleBar(Handle);
            };
        }

        public void BringToFrontSafe()
        {
            if (LauncherLogic.Quiet || IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(BringToFrontSafe)); }
                catch { }
                return;
            }
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            Show();
            Activate();
            NativeMethods.FocusWindow(Handle);
        }
    }
}
