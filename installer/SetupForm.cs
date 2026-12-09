using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace LCSCWorkbenchSetup;

internal sealed class AltiumInstall
{
    public required string ExePath { get; init; }
    public required string Version { get; init; }
    public required string DisplayName { get; init; }
    public override string ToString() => DisplayName;
}

internal sealed class AltiumProfile
{
    public required string Name { get; init; }
    public required string ExtensionsDir { get; init; }
    public bool IsInstalled { get; set; }
    public string? ExistingDataRoot { get; set; }
    public string? ExistingLibraryDir { get; set; }
    public override string ToString() => IsInstalled ? $"{Name} (Installed)" : Name;
}

internal sealed class SetupForm : Form
{
    private const string ExtensionId = "LCSCWorkbenchPanel";
    private const string UninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\LCSCWorkbench";
    private const string PayloadResourceName = "LCSCWorkbench.payload.zip";

    private readonly bool _uninstallMode;
    private readonly string _version;
    private readonly string _defaultDataRoot;
    private readonly string _defaultLibraryDir;

    private readonly Panel _altiumWarnBanner;
    private readonly Label _altiumWarnLabel;
    private readonly ComboBox _altiumCombo;
    private readonly ComboBox _profileCombo;
    private readonly Label _altiumStatusLabel;
    private readonly Label _pythonStatusLabel;
    private readonly Label _nodeStatusLabel;
    private readonly Label _npnpStatusLabel;
    private readonly TextBox _libraryDirBox;
    private readonly Button _browseButton;
    private readonly Label _libraryHintLabel;
    private readonly ProgressBar _progressBar;
    private readonly Label _statusLabel;
    private readonly LinkLabel _detailsToggle;
    private readonly TextBox _logBox;
    private readonly Button _uninstallButton;
    private readonly Button _installButton;
    private readonly Button _closeButton;
    private readonly System.Windows.Forms.Timer _altiumPollTimer;

    private readonly List<AltiumInstall> _altiumInstalls = new();
    private readonly List<AltiumProfile> _profiles = new();
    private bool _busy;
    private bool _completed;
    private bool _detailsExpanded;
    private bool _altiumRunning;
    private string? _detectedPython;
    private string? _detectedNode;
    private string? _detectedNpnp;

    private const int CollapsedHeight = 520;
    private const int ExpandedHeight = 670;

    public SetupForm(bool uninstallMode)
    {
        _uninstallMode = uninstallMode;
        _version = ReadSetupVersion();
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        _defaultDataRoot = Path.Combine(localAppData, "LCSCWorkbench", "Beta");
        _defaultLibraryDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "LCSC-Workbench-Library");

        Text = $"LCSC Workbench Setup (v{_version})";
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = true;
        BackColor = Color.FromArgb(246, 248, 250);
        Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
        ClientSize = new Size(580, CollapsedHeight);

        // Header Banner
        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 76,
            BackColor = Color.FromArgb(27, 42, 61),
            Padding = new Padding(20, 14, 20, 12)
        };
        var titleLabel = new Label
        {
            Text = "LCSC Workbench for Altium Designer",
            ForeColor = Color.White,
            Font = new Font("Segoe UI Semibold", 13.5f, FontStyle.Bold, GraphicsUnit.Point),
            AutoSize = true,
            Location = new Point(20, 14)
        };
        var subtitleLabel = new Label
        {
            Text = uninstallMode
                ? $"Version {_version}  ·  Remove extension from Altium Designer"
                : $"Version {_version}  ·  Live JLCPCB catalog, 3D footprint preview & one-click library import",
            UseMnemonic = false,
            ForeColor = Color.FromArgb(190, 208, 226),
            Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point),
            AutoSize = true,
            Location = new Point(21, 44)
        };
        header.Controls.Add(titleLabel);
        header.Controls.Add(subtitleLabel);
        Controls.Add(header);

        // Altium Running Warning Banner
        _altiumWarnBanner = new Panel
        {
            Location = new Point(20, 88),
            Size = new Size(540, 38),
            BackColor = Color.FromArgb(255, 243, 205),
            BorderStyle = BorderStyle.FixedSingle,
            Visible = false
        };
        _altiumWarnLabel = new Label
        {
            Text = "Altium Designer is running. Save your work and close it to continue.",
            ForeColor = Color.FromArgb(124, 77, 0),
            Font = new Font("Segoe UI Semibold", 9f, FontStyle.Bold, GraphicsUnit.Point),
            AutoSize = true,
            Location = new Point(10, 10)
        };
        var recheckBtn = new Button
        {
            Text = "Check Again",
            Size = new Size(92, 24),
            Location = new Point(436, 6),
            FlatStyle = FlatStyle.System
        };
        recheckBtn.Click += (_, _) => RefreshEnvironment();
        _altiumWarnBanner.Controls.Add(_altiumWarnLabel);
        _altiumWarnBanner.Controls.Add(recheckBtn);
        Controls.Add(_altiumWarnBanner);

        // Target Selection Group
        var targetGroup = new GroupBox
        {
            Text = "Altium Designer Target",
            Location = new Point(20, 134),
            Size = new Size(540, 96),
            BackColor = Color.White,
            Padding = new Padding(12, 8, 12, 8)
        };
        var altiumLbl = new Label { Text = "Installation:", Location = new Point(14, 28), AutoSize = true };
        _altiumCombo = new ComboBox
        {
            Location = new Point(104, 24),
            Size = new Size(418, 24),
            DropDownStyle = ComboBoxStyle.DropDownList
        };
        var profileLbl = new Label { Text = "Profile:", Location = new Point(14, 60), AutoSize = true };
        _profileCombo = new ComboBox
        {
            Location = new Point(104, 56),
            Size = new Size(418, 24),
            DropDownStyle = ComboBoxStyle.DropDownList
        };
        _profileCombo.SelectedIndexChanged += (_, _) => OnProfileChanged();
        targetGroup.Controls.AddRange(new Control[] { altiumLbl, _altiumCombo, profileLbl, _profileCombo });
        Controls.Add(targetGroup);

        // System Requirements Group
        var reqGroup = new GroupBox
        {
            Text = "System Check",
            Location = new Point(20, 238),
            Size = new Size(540, 110),
            BackColor = Color.White
        };
        _altiumStatusLabel = CreateStatusRow(reqGroup, "Altium 26:", 24);
        _pythonStatusLabel = CreateStatusRow(reqGroup, "Python 3.13+:", 44);
        _nodeStatusLabel = CreateStatusRow(reqGroup, "Node.js 20+:", 64);
        _npnpStatusLabel = CreateStatusRow(reqGroup, "npnp CLI:", 84);
        Controls.Add(reqGroup);

        // Library Folder Group
        var libGroup = new GroupBox
        {
            Text = "Library Output Folder",
            Location = new Point(20, 356),
            Size = new Size(540, 74),
            BackColor = Color.White
        };
        _libraryDirBox = new TextBox
        {
            Location = new Point(14, 24),
            Size = new Size(424, 24),
            Text = _defaultLibraryDir
        };
        _browseButton = new Button
        {
            Text = "Browse…",
            Location = new Point(444, 23),
            Size = new Size(80, 26),
            FlatStyle = FlatStyle.System
        };
        _browseButton.Click += (_, _) => BrowseLibraryFolder();
        _libraryHintLabel = new Label
        {
            Text = "Compiled LCSC.IntLib, schematic symbols, and PCB footprints are saved here.",
            ForeColor = Color.FromArgb(95, 107, 122),
            Font = new Font("Segoe UI", 8.25f, FontStyle.Regular, GraphicsUnit.Point),
            AutoSize = true,
            Location = new Point(14, 52)
        };
        libGroup.Controls.AddRange(new Control[] { _libraryDirBox, _browseButton, _libraryHintLabel });
        Controls.Add(libGroup);

        // Progress + Status
        _statusLabel = new Label
        {
            Text = "Checking your system…",
            Location = new Point(20, 438),
            Size = new Size(430, 18),
            ForeColor = Color.FromArgb(40, 52, 66)
        };
        _detailsToggle = new LinkLabel
        {
            Text = "Show details ▾",
            Location = new Point(468, 438),
            AutoSize = true,
            LinkColor = Color.FromArgb(37, 99, 166)
        };
        _detailsToggle.LinkClicked += (_, _) => ToggleDetails();

        _progressBar = new ProgressBar
        {
            Location = new Point(20, 459),
            Size = new Size(540, 12),
            Style = ProgressBarStyle.Continuous,
            Minimum = 0,
            Maximum = 100,
            Value = 0
        };
        Controls.Add(_statusLabel);
        Controls.Add(_detailsToggle);
        Controls.Add(_progressBar);

        // Footer Buttons
        _uninstallButton = new Button
        {
            Text = "Uninstall",
            Location = new Point(20, 480),
            Size = new Size(100, 30),
            FlatStyle = FlatStyle.System,
            Visible = false
        };
        _uninstallButton.Click += async (_, _) => await RunActionAsync(isUninstall: true);

        _installButton = new Button
        {
            Text = "Install",
            Location = new Point(348, 480),
            Size = new Size(112, 30),
            BackColor = Color.FromArgb(34, 102, 168),
            ForeColor = Color.White,
            FlatStyle = FlatStyle.Flat,
            Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold, GraphicsUnit.Point)
        };
        _installButton.FlatAppearance.BorderColor = Color.FromArgb(24, 82, 140);
        _installButton.Click += async (_, _) =>
        {
            if (_completed)
            {
                Close();
                return;
            }
            await RunActionAsync(isUninstall: false);
        };

        _closeButton = new Button
        {
            Text = "Close",
            Location = new Point(468, 480),
            Size = new Size(92, 30),
            FlatStyle = FlatStyle.System
        };
        _closeButton.Click += (_, _) => Close();

        Controls.Add(_uninstallButton);
        Controls.Add(_installButton);
        Controls.Add(_closeButton);

        // Collapsible Details Log
        _logBox = new TextBox
        {
            Location = new Point(20, 520),
            Size = new Size(540, 136),
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Vertical,
            BackColor = Color.FromArgb(24, 28, 34),
            ForeColor = Color.FromArgb(220, 228, 236),
            Font = new Font("Consolas", 8.5f, FontStyle.Regular, GraphicsUnit.Point),
            Visible = false
        };
        Controls.Add(_logBox);

        _altiumPollTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _altiumPollTimer.Tick += (_, _) =>
        {
            if (_busy || _completed) return;
            bool running = IsAltiumRunning();
            if (running != _altiumRunning)
            {
                _altiumRunning = running;
                UpdateActionState();
            }
        };

        Shown += async (_, _) =>
        {
            await Task.Run(ScanEnvironment);
            ApplyScanToUi();
            _altiumPollTimer.Start();
        };

        FormClosing += (_, e) =>
        {
            if (_busy)
            {
                MessageBox.Show(this, "Please wait for the current operation to finish.", "LCSC Workbench Setup",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                e.Cancel = true;
            }
        };
    }

    private static string ReadSetupVersion()
    {
        var attr = Assembly.GetExecutingAssembly().GetCustomAttribute<AssemblyInformationalVersionAttribute>();
        string raw = attr?.InformationalVersion ?? "0.1.18-beta";
        int plus = raw.IndexOf('+');
        return plus > 0 ? raw[..plus] : raw;
    }

    private static Label CreateStatusRow(Control parent, string title, int y)
    {
        var key = new Label
        {
            Text = title,
            Location = new Point(14, y),
            Size = new Size(92, 18),
            ForeColor = Color.FromArgb(80, 92, 106)
        };
        var val = new Label
        {
            Text = "Checking…",
            Location = new Point(108, y),
            Size = new Size(416, 18),
            AutoEllipsis = true
        };
        parent.Controls.Add(key);
        parent.Controls.Add(val);
        return val;
    }

    private void ToggleDetails(bool? forceOpen = null)
    {
        _detailsExpanded = forceOpen ?? !_detailsExpanded;
        _logBox.Visible = _detailsExpanded;
        _detailsToggle.Text = _detailsExpanded ? "Hide details ▴" : "Show details ▾";
        ClientSize = new Size(580, _detailsExpanded ? ExpandedHeight : CollapsedHeight);
    }

    private void BrowseLibraryFolder()
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = "Select the folder where LCSC Workbench will store your compiled Altium library (LCSC.IntLib).",
            UseDescriptionForTitle = true,
            SelectedPath = Directory.Exists(_libraryDirBox.Text) ? _libraryDirBox.Text : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
        };
        if (dialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dialog.SelectedPath))
        {
            _libraryDirBox.Text = dialog.SelectedPath;
        }
    }

    private void RefreshEnvironment()
    {
        if (_busy) return;
        ScanEnvironment();
        ApplyScanToUi();
    }

    private static bool IsAltiumRunning()
    {
        try { return Process.GetProcessesByName("X2").Length > 0; }
        catch { return false; }
    }

    private void ScanEnvironment()
    {
        _altiumInstalls.Clear();
        _profiles.Clear();
        _altiumRunning = IsAltiumRunning();

        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string altiumRoot = Path.Combine(programFiles, "Altium");
        if (Directory.Exists(altiumRoot))
        {
            foreach (string dir in Directory.GetDirectories(altiumRoot))
            {
                string exe = Path.Combine(dir, "X2.exe");
                if (!File.Exists(exe)) continue;
                string sys = Path.Combine(dir, "System");
                bool hasSdk = File.Exists(Path.Combine(sys, "Altium.SDK.dll")) &&
                              File.Exists(Path.Combine(sys, "Microsoft.Web.WebView2.WinForms.dll"));
                if (!hasSdk) continue;
                string ver = FileVersionInfo.GetVersionInfo(exe).ProductVersion ?? "Unknown";
                _altiumInstalls.Add(new AltiumInstall
                {
                    ExePath = exe,
                    Version = ver,
                    DisplayName = $"Altium Designer {ver} ({Path.GetFileName(dir)})"
                });
            }
        }
        _altiumInstalls.Sort((a, b) =>
        {
            int Rank(AltiumInstall x) => x.ExePath.Contains(@"\AD26\", StringComparison.OrdinalIgnoreCase) ? 0
                : x.ExePath.Contains(@"\ADAgile\", StringComparison.OrdinalIgnoreCase) ? 1 : 2;
            int cmp = Rank(a).CompareTo(Rank(b));
            return cmp != 0 ? cmp : string.Compare(a.ExePath, b.ExePath, StringComparison.OrdinalIgnoreCase);
        });

        string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        string appAltium = Path.Combine(appData, "Altium");
        var profileRegex = new Regex(@"^Altium Designer(?: .+)? \{[A-Fa-f0-9-]+\}$", RegexOptions.IgnoreCase);
        if (Directory.Exists(appAltium))
        {
            foreach (string dir in Directory.GetDirectories(appAltium))
            {
                string name = Path.GetFileName(dir);
                if (!profileRegex.IsMatch(name)) continue;
                string extDir = Path.Combine(programData, "Altium", name, "Extensions");
                if (!File.Exists(Path.Combine(extDir, "ExtensionsRegistry.xml"))) continue;
                string target = Path.Combine(extDir, ExtensionId);
                bool installed = Directory.Exists(target);
                string? existingDataRoot = null;
                string? existingLibDir = null;
                string backendJson = Path.Combine(target, "backend.json");
                if (File.Exists(backendJson))
                {
                    try
                    {
                        using var doc = JsonDocument.Parse(File.ReadAllText(backendJson));
                        if (doc.RootElement.TryGetProperty("script", out var scriptProp))
                        {
                            string? scriptPath = scriptProp.GetString();
                            if (!string.IsNullOrEmpty(scriptPath))
                            {
                                existingDataRoot = Path.GetDirectoryName(Path.GetDirectoryName(scriptPath));
                            }
                        }
                    }
                    catch { }
                }
                if (!string.IsNullOrEmpty(existingDataRoot))
                {
                    string iniPath = Path.Combine(existingDataRoot, "library-settings.ini");
                    if (File.Exists(iniPath))
                    {
                        foreach (string line in File.ReadAllLines(iniPath))
                        {
                            if (line.StartsWith("publications=", StringComparison.OrdinalIgnoreCase))
                            {
                                existingLibDir = line["publications=".Length..].Trim();
                            }
                        }
                    }
                }
                _profiles.Add(new AltiumProfile
                {
                    Name = name,
                    ExtensionsDir = extDir,
                    IsInstalled = installed,
                    ExistingDataRoot = existingDataRoot,
                    ExistingLibraryDir = existingLibDir
                });
            }
        }

        _detectedPython = DetectPython313();
        _detectedNode = DetectNode20();
        _detectedNpnp = DetectNpnp();
    }

    private static string? RunQuickOutput(string fileName, string arguments)
    {
        try
        {
            using var proc = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = fileName,
                    Arguments = arguments,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                }
            };
            proc.Start();
            string stdout = proc.StandardOutput.ReadToEnd();
            string stderr = proc.StandardError.ReadToEnd();
            if (!proc.WaitForExit(3500))
            {
                try { proc.Kill(); } catch { }
                return null;
            }
            return proc.ExitCode == 0 ? (string.IsNullOrWhiteSpace(stdout) ? stderr : stdout).Trim() : null;
        }
        catch { return null; }
    }

    private static string? DetectPython313()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var candidates = new List<string>
        {
            Path.Combine(local, "LCSCWorkbench", "tools", "python", "python.exe"),
            Path.Combine(local, "Programs", "Python", "Python314", "python.exe"),
            Path.Combine(local, "Programs", "Python", "Python313", "python.exe"),
            @"C:\Program Files\Python314\python.exe",
            @"C:\Program Files\Python313\python.exe"
        };
        string? fromPath = FindOnPath("python.exe");
        if (fromPath != null) candidates.Add(fromPath);

        foreach (string exe in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!File.Exists(exe)) continue;
            string? ver = RunQuickOutput(exe, "-c \"import sys; assert sys.version_info >= (3,13); print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')\"");
            if (!string.IsNullOrEmpty(ver)) return $"Python {ver} ({exe})";
        }
        return null;
    }

    private static string? DetectNode20()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var candidates = new List<string>
        {
            Path.Combine(local, "LCSCWorkbench", "tools", "nodejs", "node.exe"),
            @"C:\Program Files\nodejs\node.exe"
        };
        string? fromPath = FindOnPath("node.exe");
        if (fromPath != null) candidates.Add(fromPath);

        foreach (string exe in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!File.Exists(exe)) continue;
            string? ver = RunQuickOutput(exe, "--version");
            if (ver != null && ver.StartsWith("v") && int.TryParse(ver[1..].Split('.')[0], out int major) && major >= 20)
            {
                return $"Node.js {ver} ({exe})";
            }
        }
        return null;
    }

    private static string? DetectNpnp()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var candidates = new List<string>
        {
            Path.Combine(local, "LCSCWorkbench", "tools", "npnp.exe"),
            Path.Combine(local, "LCSCWorkbench", "Tools", "npnp", "npnp.exe")
        };
        string? fromPath = FindOnPath("npnp.exe");
        if (fromPath != null) candidates.Add(fromPath);

        foreach (string exe in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!File.Exists(exe)) continue;
            string? ver = RunQuickOutput(exe, "--version");
            return string.IsNullOrEmpty(ver) ? exe : $"{ver} ({exe})";
        }
        return null;
    }

    private static string? FindOnPath(string exeName)
    {
        string? envPath = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrEmpty(envPath)) return null;
        foreach (string dir in envPath.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                string full = Path.Combine(dir.Trim(), exeName);
                if (File.Exists(full)) return full;
            }
            catch { }
        }
        return null;
    }

    private void ApplyScanToUi()
    {
        _altiumCombo.Items.Clear();
        foreach (var item in _altiumInstalls) _altiumCombo.Items.Add(item);
        if (_altiumCombo.Items.Count > 0) _altiumCombo.SelectedIndex = 0;

        _profileCombo.Items.Clear();
        foreach (var p in _profiles) _profileCombo.Items.Add(p);
        if (_profileCombo.Items.Count > 0)
        {
            int installedIdx = _profiles.FindIndex(p => p.IsInstalled);
            _profileCombo.SelectedIndex = installedIdx >= 0 ? installedIdx : 0;
        }

        if (_altiumInstalls.Count > 0 && _profiles.Count > 0)
            SetStatusRow(_altiumStatusLabel, $"✓  {_altiumInstalls[0].DisplayName}", Color.FromArgb(22, 121, 74));
        else if (_altiumInstalls.Count == 0)
            SetStatusRow(_altiumStatusLabel, "✕  Altium Designer 26 not found (required)", Color.FromArgb(185, 45, 45));
        else
            SetStatusRow(_altiumStatusLabel, "✕  No Altium profile found — open & close Altium once first", Color.FromArgb(185, 45, 45));

        SetToolRow(_pythonStatusLabel, _detectedPython, "Will install Python 3.13 automatically (user folder)");
        SetToolRow(_nodeStatusLabel, _detectedNode, "Will install Node.js 22 LTS automatically (user folder)");
        SetToolRow(_npnpStatusLabel, _detectedNpnp, "Will install npnp 3.1.0 automatically (user folder)");

        OnProfileChanged();
    }

    private static void SetStatusRow(Label label, string text, Color color)
    {
        label.Text = text;
        label.ForeColor = color;
    }

    private static void SetToolRow(Label label, string? detected, string autoText)
    {
        if (!string.IsNullOrEmpty(detected))
            SetStatusRow(label, $"✓  {detected}", Color.FromArgb(22, 121, 74));
        else
            SetStatusRow(label, $"○  {autoText}", Color.FromArgb(146, 94, 0));
    }

    private void OnProfileChanged()
    {
        var profile = _profileCombo.SelectedItem as AltiumProfile;
        if (profile != null && !string.IsNullOrEmpty(profile.ExistingLibraryDir))
        {
            _libraryDirBox.Text = profile.ExistingLibraryDir;
            _libraryDirBox.Enabled = false;
            _browseButton.Enabled = false;
            _libraryHintLabel.Text = "Existing library folder will be preserved during update (change anytime in Settings).";
        }
        else
        {
            _libraryDirBox.Text = _defaultLibraryDir;
            _libraryDirBox.Enabled = !_uninstallMode;
            _browseButton.Enabled = !_uninstallMode;
            _libraryHintLabel.Text = "Compiled LCSC.IntLib, schematic symbols, and PCB footprints are saved here.";
        }
        UpdateActionState();
    }

    private void UpdateActionState()
    {
        var profile = _profileCombo.SelectedItem as AltiumProfile;
        bool hasAltium = _altiumInstalls.Count > 0 && profile != null;
        bool isInstalled = profile?.IsInstalled == true;
        bool hasPayload = Assembly.GetExecutingAssembly().GetManifestResourceInfo(PayloadResourceName) != null;

        _altiumWarnBanner.Visible = _altiumRunning && !_completed;

        _uninstallButton.Visible = isInstalled;
        _uninstallButton.Enabled = !_busy && hasAltium && !_altiumRunning && isInstalled;

        if (_completed)
        {
            _installButton.Text = "Finish";
            _installButton.Enabled = true;
            _closeButton.Enabled = true;
            return;
        }

        if (_uninstallMode && isInstalled)
        {
            _installButton.Text = "Update";
            _installButton.Enabled = !_busy && hasAltium && !_altiumRunning && hasPayload;
            _statusLabel.Text = _altiumRunning
                ? "Close Altium Designer to uninstall LCSC Workbench."
                : "Click Uninstall to remove LCSC Workbench from Altium Designer.";
        }
        else
        {
            _installButton.Text = isInstalled ? "Update" : "Install";
            _installButton.Enabled = !_busy && hasAltium && !_altiumRunning && hasPayload;
            if (!hasPayload)
                _statusLabel.Text = "Installer payload is missing. Rebuild with Build-Package.ps1.";
            else if (!hasAltium)
                _statusLabel.Text = "Altium Designer 26 with an initialized profile is required.";
            else if (_altiumRunning)
                _statusLabel.Text = "Waiting for Altium Designer to close…";
            else
                _statusLabel.Text = isInstalled
                    ? "Ready to update your existing installation (keeps libraries & favorites)."
                    : "Ready to install LCSC Workbench for Altium Designer.";
        }
    }

    private void AppendLog(string line)
    {
        if (InvokeRequired)
        {
            BeginInvoke(() => AppendLog(line));
            return;
        }
        _logBox.AppendText(line + Environment.NewLine);
        UpdateProgressFromLine(line);
    }

    private void UpdateProgressFromLine(string line)
    {
        if (line.Contains("Downloading Python", StringComparison.OrdinalIgnoreCase))
            SetProgress(22, "Downloading Python 3.13…");
        else if (line.Contains("Downloading Node.js", StringComparison.OrdinalIgnoreCase))
            SetProgress(38, "Downloading Node.js 22 LTS…");
        else if (line.Contains("Downloading ref42/npnp", StringComparison.OrdinalIgnoreCase))
            SetProgress(52, "Downloading npnp CLI…");
        else if (line.Contains("Library integration enabled:", StringComparison.OrdinalIgnoreCase))
            SetProgress(64, "Installing library integration dependencies…");
        else if (line.Contains("added ", StringComparison.OrdinalIgnoreCase) && line.Contains("packages", StringComparison.OrdinalIgnoreCase))
            SetProgress(80, "Registering extension in Altium Designer…");
        else if (line.Contains("Registry backup:", StringComparison.OrdinalIgnoreCase))
            SetProgress(92, "Finalizing registration…");
        else if (line.Contains("Installed!", StringComparison.OrdinalIgnoreCase))
            SetProgress(100, "Installation complete!");
        else if (line.Contains("Extension files moved to:", StringComparison.OrdinalIgnoreCase))
            SetProgress(95, "Finalizing uninstall…");
    }

    private void SetProgress(int value, string status)
    {
        if (InvokeRequired)
        {
            BeginInvoke(() => SetProgress(value, status));
            return;
        }
        _progressBar.Value = Math.Clamp(value, 0, 100);
        _statusLabel.Text = status;
    }

    private async Task RunActionAsync(bool isUninstall)
    {
        var altium = _altiumCombo.SelectedItem as AltiumInstall;
        var profile = _profileCombo.SelectedItem as AltiumProfile;
        if (altium == null || profile == null) return;

        if (isUninstall)
        {
            var confirm = MessageBox.Show(
                this,
                "Remove LCSC Workbench from Altium Designer?\n\nYour compiled library (LCSC.IntLib) and Favorites will be kept safely.",
                "Uninstall LCSC Workbench",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (confirm != DialogResult.Yes) return;
        }

        _busy = true;
        _logBox.Clear();
        _installButton.Enabled = false;
        _uninstallButton.Enabled = false;
        _closeButton.Enabled = false;
        _altiumCombo.Enabled = false;
        _profileCombo.Enabled = false;
        _libraryDirBox.Enabled = false;
        _browseButton.Enabled = false;

        string tempRoot = Path.Combine(Path.GetTempPath(), $"lcsc-wb-setup-{Guid.NewGuid():N}");
        try
        {
            SetProgress(8, isUninstall ? "Preparing uninstaller…" : "Extracting package files…");
            string payloadDir = await Task.Run(() => ExtractEmbeddedPayload(tempRoot));
            string installScript = Path.Combine(payloadDir, "Install.ps1");
            if (!File.Exists(installScript))
                throw new InvalidOperationException("Embedded package is missing Install.ps1.");

            string dataRoot = profile.ExistingDataRoot ?? _defaultDataRoot;
            var args = new List<string>
            {
                "-NoProfile",
                "-ExecutionPolicy", "Bypass",
                "-File", installScript,
                "-AltiumExe", altium.ExePath,
                "-ExtensionsDir", profile.ExtensionsDir,
                "-DataRoot", dataRoot
            };

            if (isUninstall)
            {
                args.Add("-Uninstall");
                SetProgress(35, "Removing LCSC Workbench from Altium Designer…");
            }
            else
            {
                args.Add(profile.IsInstalled ? "-Upgrade" : "-Install");
                args.Add("-Bootstrap");
                string chosenLib = _libraryDirBox.Text.Trim();
                if (!string.IsNullOrEmpty(chosenLib) && string.IsNullOrEmpty(profile.ExistingLibraryDir))
                {
                    args.Add("-LibraryDir");
                    args.Add(chosenLib);
                }
                SetProgress(15, "Checking tools and installing files…");
            }

            int exitCode = await RunPowerShellAsync(args);
            if (exitCode != 0)
            {
                throw new InvalidOperationException($"Setup script exited with code {exitCode}. See details below.");
            }

            if (isUninstall)
            {
                RemoveAddRemoveProgramsEntry();
                SetProgress(100, "Uninstalled! Your libraries and favorites were kept safely.");
                MessageBox.Show(
                    this,
                    "LCSC Workbench has been removed from Altium Designer.\nYour compiled libraries and favorites were kept safely.",
                    "Uninstall Complete",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
            }
            else
            {
                RegisterAddRemoveProgramsEntry(dataRoot);
                SetProgress(100, "Installed! Open Altium Designer and select 'LCSC Workbench' next to Help.");
                MessageBox.Show(
                    this,
                    "LCSC Workbench has been installed successfully!\n\nStart Altium Designer and click \"LCSC Workbench\" on the top menu bar (next to Help) to open the panel.",
                    "Installation Complete",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
            }

            _completed = true;
            ScanEnvironment();
            ApplyScanToUi();
        }
        catch (Exception ex)
        {
            AppendLog("ERROR: " + ex.Message);
            SetProgress(0, "Setup did not complete. See details below.");
            ToggleDetails(forceOpen: true);
            MessageBox.Show(this, ex.Message, "LCSC Workbench Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        finally
        {
            _busy = false;
            _altiumCombo.Enabled = !_completed;
            _profileCombo.Enabled = !_completed;
            _closeButton.Enabled = true;
            UpdateActionState();
            try
            {
                if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true);
            }
            catch { }
        }
    }

    private static string ExtractEmbeddedPayload(string tempRoot)
    {
        Directory.CreateDirectory(tempRoot);
        using Stream? stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(PayloadResourceName);
        if (stream == null)
            throw new InvalidOperationException("This setup executable does not contain an embedded release payload.");

        string zipFile = Path.Combine(tempRoot, "payload.zip");
        using (var fs = File.Create(zipFile))
        {
            stream.CopyTo(fs);
        }
        string extractDir = Path.Combine(tempRoot, "extract");
        ZipFile.ExtractToDirectory(zipFile, extractDir, overwriteFiles: true);

        if (File.Exists(Path.Combine(extractDir, "Install.ps1")))
            return extractDir;
        string[] subdirs = Directory.GetDirectories(extractDir);
        if (subdirs.Length == 1 && File.Exists(Path.Combine(subdirs[0], "Install.ps1")))
            return subdirs[0];
        throw new InvalidOperationException("Could not locate Install.ps1 inside the embedded release archive.");
    }

    private Task<int> RunPowerShellAsync(IReadOnlyList<string> args)
    {
        var tcs = new TaskCompletionSource<int>();
        var psi = new ProcessStartInfo
        {
            FileName = "powershell.exe",
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        foreach (string a in args) psi.ArgumentList.Add(a);

        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        proc.OutputDataReceived += (_, e) => { if (e.Data != null) AppendLog(e.Data); };
        proc.ErrorDataReceived += (_, e) => { if (e.Data != null) AppendLog(e.Data); };
        proc.Exited += (_, _) =>
        {
            int code = proc.ExitCode;
            proc.Dispose();
            tcs.TrySetResult(code);
        };
        proc.Start();
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();
        return tcs.Task;
    }

    private void RegisterAddRemoveProgramsEntry(string dataRoot)
    {
        try
        {
            string? selfExe = Environment.ProcessPath;
            string savedSetup = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "LCSCWorkbench",
                "LCSC-Workbench-Setup.exe");
            Directory.CreateDirectory(Path.GetDirectoryName(savedSetup)!);
            if (!string.IsNullOrEmpty(selfExe) && File.Exists(selfExe) &&
                !string.Equals(Path.GetFullPath(selfExe), Path.GetFullPath(savedSetup), StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(selfExe, savedSetup, overwrite: true);
            }

            using var key = Registry.CurrentUser.CreateSubKey(UninstallRegPath);
            key.SetValue("DisplayName", "LCSC Workbench for Altium Designer");
            key.SetValue("DisplayVersion", _version);
            key.SetValue("Publisher", "LCSC Workbench");
            key.SetValue("InstallLocation", dataRoot);
            key.SetValue("UninstallString", $"\"{savedSetup}\" --uninstall");
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
        catch (Exception ex)
        {
            AppendLog("Note: Could not register Windows Uninstall entry: " + ex.Message);
        }
    }

    private static void RemoveAddRemoveProgramsEntry()
    {
        try
        {
            Registry.CurrentUser.DeleteSubKeyTree(UninstallRegPath, throwOnMissingSubKey: false);
        }
        catch { }
    }
}
