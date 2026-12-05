using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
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
            Rectangle bounds = ClientRectangle;
            using (SolidBrush track = new SolidBrush(Color.FromArgb(39, 39, 42)))
            {
                g.FillRectangle(track, bounds);
            }
            if (_value > 0 && bounds.Width > 0)
            {
                int fillWidth = Math.Max(4, (int)Math.Round(bounds.Width * (_value / 100.0)));
                Rectangle fill = new Rectangle(bounds.X, bounds.Y, Math.Min(bounds.Width, fillWidth), bounds.Height);
                using (SolidBrush bar = new SolidBrush(Color.FromArgb(167, 139, 250)))
                {
                    g.FillRectangle(bar, fill);
                }
            }
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly Label _titleLabel;
        private readonly Label _statusLabel;
        private readonly Label _percentLabel;
        private readonly AccentProgressBar _progressBar;
        private readonly Button _cancelButton;
        private readonly Button _openLogsButton;
        private readonly Button _repairButton;
        private readonly TextBox _errorBox;
        private readonly Action _onCancel;
        private string _logFolder;
        private bool _inErrorState;
        private Action _onRepair;

        public SetupForm(string heading, string initialStatus, Icon appIcon, Action onCancel)
        {
            _onCancel = onCancel;
            Text = "AutoClipper";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(460, 178);
            BackColor = Color.FromArgb(14, 14, 16);
            ForeColor = Color.FromArgb(244, 244, 245);
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            if (appIcon != null)
            {
                Icon = appIcon;
            }

            _titleLabel = new Label();
            _titleLabel.Text = heading;
            _titleLabel.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            _titleLabel.ForeColor = Color.FromArgb(250, 250, 250);
            _titleLabel.Location = new Point(24, 22);
            _titleLabel.Size = new Size(412, 28);
            Controls.Add(_titleLabel);

            _statusLabel = new Label();
            _statusLabel.Text = initialStatus;
            _statusLabel.ForeColor = Color.FromArgb(161, 161, 170);
            _statusLabel.Location = new Point(24, 56);
            _statusLabel.Size = new Size(360, 22);
            _statusLabel.AutoEllipsis = true;
            Controls.Add(_statusLabel);

            _percentLabel = new Label();
            _percentLabel.Text = "0%";
            _percentLabel.ForeColor = Color.FromArgb(167, 139, 250);
            _percentLabel.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            _percentLabel.TextAlign = ContentAlignment.TopRight;
            _percentLabel.Location = new Point(386, 56);
            _percentLabel.Size = new Size(50, 22);
            Controls.Add(_percentLabel);

            _progressBar = new AccentProgressBar();
            _progressBar.Location = new Point(24, 88);
            _progressBar.Size = new Size(412, 10);
            Controls.Add(_progressBar);

            _errorBox = new TextBox();
            _errorBox.Multiline = true;
            _errorBox.ReadOnly = true;
            _errorBox.BorderStyle = BorderStyle.FixedSingle;
            _errorBox.BackColor = Color.FromArgb(24, 24, 27);
            _errorBox.ForeColor = Color.FromArgb(228, 228, 231);
            _errorBox.Location = new Point(24, 58);
            _errorBox.Size = new Size(412, 118);
            _errorBox.ScrollBars = ScrollBars.Vertical;
            _errorBox.Visible = false;
            Controls.Add(_errorBox);

            _openLogsButton = new Button();
            _openLogsButton.Text = "Open Logs Folder";
            _openLogsButton.FlatStyle = FlatStyle.Flat;
            _openLogsButton.BackColor = Color.FromArgb(39, 39, 42);
            _openLogsButton.ForeColor = Color.FromArgb(244, 244, 245);
            _openLogsButton.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
            _openLogsButton.Size = new Size(138, 32);
            _openLogsButton.Location = new Point(24, 192);
            _openLogsButton.Visible = false;
            _openLogsButton.Click += delegate
            {
                if (!string.IsNullOrEmpty(_logFolder) && Directory.Exists(_logFolder))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo("explorer.exe", LauncherLogic.QuoteArg(_logFolder))
                        {
                            UseShellExecute = true
                        });
                    }
                    catch
                    {
                        // Ignore Explorer failures.
                    }
                }
            };
            Controls.Add(_openLogsButton);

            _repairButton = new Button();
            _repairButton.Text = "Repair";
            _repairButton.FlatStyle = FlatStyle.Flat;
            _repairButton.BackColor = Color.FromArgb(39, 39, 42);
            _repairButton.ForeColor = Color.FromArgb(244, 244, 245);
            _repairButton.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
            _repairButton.Size = new Size(92, 32);
            _repairButton.Location = new Point(244, 192);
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

            _cancelButton = new Button();
            _cancelButton.Text = "Cancel";
            _cancelButton.FlatStyle = FlatStyle.Flat;
            _cancelButton.BackColor = Color.FromArgb(39, 39, 42);
            _cancelButton.ForeColor = Color.FromArgb(244, 244, 245);
            _cancelButton.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
            _cancelButton.Size = new Size(92, 32);
            _cancelButton.Location = new Point(344, 124);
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

        public void ShowErrorSafe(string heading, string readableMessage, string logPath)
        {
            ShowErrorSafe(heading, readableMessage, logPath, null);
        }

        /// <summary>Show a readable error; with <paramref name="onRepair"/> a Repair button reruns setup.</summary>
        public void ShowErrorSafe(string heading, string readableMessage, string logPath, Action onRepair)
        {
            if (IsDisposed)
            {
                return;
            }
            if (InvokeRequired)
            {
                try { Invoke(new Action(delegate { ShowErrorSafe(heading, readableMessage, logPath, onRepair); })); }
                catch { }
                return;
            }
            _inErrorState = true;
            _onRepair = onRepair;
            _repairButton.Visible = onRepair != null;
            _logFolder = !string.IsNullOrEmpty(logPath) ? Path.GetDirectoryName(logPath) : null;

            ClientSize = new Size(460, 242);
            _titleLabel.Text = heading;
            _titleLabel.ForeColor = Color.FromArgb(248, 113, 113);
            _statusLabel.Visible = false;
            _percentLabel.Visible = false;
            _progressBar.Visible = false;

            _errorBox.Text = (readableMessage ?? string.Empty).Replace("\r\n", "\n").Replace("\n", "\r\n");
            _errorBox.Visible = true;
            _errorBox.SelectionStart = 0;
            _errorBox.SelectionLength = 0;

            _openLogsButton.Visible = !string.IsNullOrEmpty(_logFolder) && Directory.Exists(_logFolder);
            _cancelButton.Text = "Close";
            _cancelButton.Enabled = true;
            _cancelButton.Location = new Point(344, 192);
            BringToFrontSafe();
        }

        public void BringToFrontSafe()
        {
            if (IsDisposed)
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

        public FallbackControlForm(string webUrl, Icon appIcon, Func<string> failedServer)
        {
            Text = "AutoClipper";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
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

            Button openBtn = new Button();
            openBtn.Text = "Open AutoClipper";
            openBtn.FlatStyle = FlatStyle.Flat;
            openBtn.BackColor = Color.FromArgb(167, 139, 250);
            openBtn.ForeColor = Color.FromArgb(14, 14, 16);
            openBtn.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            openBtn.FlatAppearance.BorderSize = 0;
            openBtn.Size = new Size(146, 34);
            openBtn.Location = new Point(22, 116);
            openBtn.Click += delegate
            {
                try { Process.Start(new ProcessStartInfo(webUrl) { UseShellExecute = true }); }
                catch { }
            };
            Controls.Add(openBtn);

            Button quitBtn = new Button();
            quitBtn.Text = "Quit AutoClipper";
            quitBtn.FlatStyle = FlatStyle.Flat;
            quitBtn.BackColor = Color.FromArgb(39, 39, 42);
            quitBtn.ForeColor = Color.FromArgb(244, 244, 245);
            quitBtn.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
            quitBtn.Size = new Size(126, 34);
            quitBtn.Location = new Point(272, 116);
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
            if (IsDisposed)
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
