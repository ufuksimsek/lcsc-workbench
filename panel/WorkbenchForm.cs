using System.Diagnostics;
using System.IO;
using System.Net.Mail;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;
using DXP;
using EDP;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CSharpPlugin;

internal sealed class WorkbenchForm : ServerPanelForm
{
    private const string Origin = "https://workbench.local";
    private static readonly string Folder = Path.GetDirectoryName(typeof(WorkbenchForm).Assembly.Location)!;
    private static readonly HashSet<string> Actions = [
        "summary", "settings", "installed", "keys", "search", "facet", "live", "photos", "model3d", "add", "place", "remove", "refresh"
    ];
    private readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    private readonly Label status = new() {
        Dock = DockStyle.Fill, TextAlign = System.Drawing.ContentAlignment.MiddleCenter,
        Text = "Opening LCSC Workbench…", ForeColor = System.Drawing.Color.Gainsboro
    };
    private static readonly object LogGate = new();
    private Process? backend;
    private bool initialized;

    public WorkbenchForm()
    {
        Text = "LCSC Workbench";
        BackColor = System.Drawing.Color.FromArgb(19, 32, 40);
        browser.Visible = false;
        Controls.Add(browser);
        Controls.Add(status);
        VisibleChanged += (_, _) => { if (Visible) Initialize(); };
        Disposed += (_, _) => StopBackend();
    }

    public async void Initialize()
    {
        if (initialized || IsDisposed) return;
        initialized = true;
        try
        {
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "LCSCWorkbench", "BetaWebView2");
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
            if (IsDisposed) return;
            await browser.EnsureCoreWebView2Async(environment);
            var web = browser.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping("workbench.local", Path.Combine(Folder, "ui"),
                CoreWebView2HostResourceAccessKind.Deny);
            web.Settings.AreHostObjectsAllowed = false;
            web.Settings.AreDevToolsEnabled = false;
            web.Settings.AreDefaultContextMenusEnabled = false;
            web.Settings.IsStatusBarEnabled = false;
            web.NavigationStarting += (_, e) => e.Cancel = !IsLocal(e.Uri);
            web.NewWindowRequested += (_, e) => {
                e.Handled = true;
                OpenExternal(e.Uri);
            };
            web.WebMessageReceived += OnMessage;
            web.Navigate(Origin + "/index.html");
            status.Visible = false;
            browser.Visible = true;
        }
        catch (Exception error)
        {
            status.Text = $"Could not open Workbench.\n{error.Message}";
            initialized = false;
        }
    }

    private static bool IsLocal(string source) =>
        Uri.TryCreate(source, UriKind.Absolute, out var uri) &&
        uri.GetLeftPart(UriPartial.Authority) == Origin;

    private static void OpenExternal(string address)
    {
        if (Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Scheme == "https" &&
            uri.Host is "www.lcsc.com" or "assets.lcsc.com" or "assets.szlcsc.com" or "wmsc.lcsc.com")
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
    }

    private void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs message)
    {
        if (!IsLocal(message.Source) || message.WebMessageAsJson.Length > 200_000) return;
        int id = 0;
        try
        {
            using var doc = JsonDocument.Parse(message.WebMessageAsJson);
            var envelope = doc.RootElement;
            id = envelope.GetProperty("id").GetInt32();
            var action = envelope.GetProperty("action").GetString() ?? "";
            if (action == "supportContact")
            {
                var data = envelope.GetProperty("data");
                var channel = data.TryGetProperty("channel", out var value) ? value.GetString() : null;
                var contact = SupportContact(channel);
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, result = contact }));
                return;
            }
            if (action == "openLibraryProject")
            {
                OpenLibraryProject();
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, result = true }));
                return;
            }
            if (action == "openFolder")
            {
                var data = envelope.GetProperty("data");
                var folder = data.GetProperty("path").GetString() ?? "";
                if (File.Exists(folder)) folder = Path.GetDirectoryName(folder) ?? "";
                while (folder.Length > 0 && !Directory.Exists(folder))
                    folder = Path.GetDirectoryName(folder) ?? "";
                if (folder.Length == 0 || !Directory.Exists(folder))
                    throw new DirectoryNotFoundException("The selected folder does not exist yet.");
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{folder}\"") { UseShellExecute = true });
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, result = true }));
                return;
            }
            if (action == "chooseFolder")
            {
                var data = envelope.GetProperty("data");
                var folder = data.GetProperty("path").GetString();
                using var picker = new FolderBrowserDialog {
                    Description = "Select a Workbench folder",
                    UseDescriptionForTitle = true,
                    SelectedPath = Directory.Exists(folder) ? folder! : ""
                };
                var result = picker.ShowDialog(this) == DialogResult.OK ? picker.SelectedPath : null;
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, result }));
                return;
            }
            if (!Actions.Contains(action))
                throw new InvalidOperationException("Unknown panel action.");
            EnsureBackend();
            backend!.StandardInput.WriteLine(message.WebMessageAsJson);
            backend.StandardInput.Flush();
        }
        catch (Exception error)
        {
            browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, error = error.Message }));
        }
    }

    private static object SupportContact(string? channel)
    {
        var file = Path.Combine(Folder, "ui", "support.json");
        using var document = JsonDocument.Parse(File.Exists(file) ? File.ReadAllText(file) : "{}");
        var config = document.RootElement;
        string Read(string key) => config.TryGetProperty(key, out var value) ? value.GetString()?.Trim() ?? "" : "";

        var name = Read("name");
        var email = Read("email");
        var emailUrl = "";
        if (MailAddress.TryCreate(email, out var mailbox) && mailbox.Address == email)
            emailUrl = $"mailto:{Uri.EscapeDataString(mailbox.User)}@{mailbox.Host}";

        var linkedIn = "";
        if (Uri.TryCreate(Read("linkedIn"), UriKind.Absolute, out var profile) && profile.Scheme == Uri.UriSchemeHttps &&
            profile.IsDefaultPort && profile.UserInfo.Length == 0 && profile.Host is "www.linkedin.com" or "linkedin.com" &&
            (profile.AbsolutePath.StartsWith("/in/", StringComparison.Ordinal) ||
             profile.AbsolutePath.StartsWith("/company/", StringComparison.Ordinal)))
            linkedIn = profile.AbsoluteUri;

        if (channel is null) return new { name, email = emailUrl.Length > 0 ? email : "", emailUrl, linkedIn };
        var address = channel switch { "email" => emailUrl, "linkedin" => linkedIn, _ => "" };
        if (address.Length == 0) throw new InvalidOperationException("This support link is unavailable.");
        try
        {
            Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new InvalidOperationException(channel == "email"
                ? "No email app could be opened. Copy the address into your email app."
                : "The LinkedIn profile could not be opened.");
        }
        return true;
    }

    private static void OpenLibraryProject()
    {
        using var config = JsonDocument.Parse(File.ReadAllText(Path.Combine(Folder, "backend.json")));
        if (!config.RootElement.TryGetProperty("bridgeRoot", out var bridge) ||
            bridge.GetString() is not { Length: > 0 } root)
            throw new InvalidOperationException("Workbench library integration is not configured.");

        var project = Path.GetFullPath(Path.Combine(root, "Library", "LCSC.LibPkg"));
        if (!File.Exists(project))
            throw new FileNotFoundException("Add a part to the library first to create LCSC.LibPkg.");

        if (DXP.GlobalVars.Client.GetDXPWorkspace() is not IWorkspace workspace ||
            workspace.DM_OpenProject(project, true) == null)
            throw new InvalidOperationException("Altium could not open LCSC.LibPkg.");
    }

    private void EnsureBackend()
    {
        if (backend is { HasExited: false }) return;
        StopBackend();
        using var config = JsonDocument.Parse(File.ReadAllText(Path.Combine(Folder, "backend.json")));
        var python = config.RootElement.GetProperty("python").GetString()!;
        var script = config.RootElement.GetProperty("script").GetString()!;
        var start = new ProcessStartInfo(python) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = Path.GetDirectoryName(script)!
        };
        foreach (var (property, variable) in new[] { ("bridgeRoot", "LCSC_WORKBENCH_BRIDGE_ROOT"),
                     ("footprintsRoot", "LCSC_STANDARD_FOOTPRINTS") })
        {
            if (config.RootElement.TryGetProperty(property, out var overridePath) &&
                overridePath.GetString() is { Length: > 0 } directory)
                start.Environment[variable] = directory;
        }
        start.ArgumentList.Add("-X");
        start.ArgumentList.Add("utf8");
        start.ArgumentList.Add("-u");
        start.ArgumentList.Add(script);
        var process = new Process { StartInfo = start, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, line) => {
            if (line.Data is { } output) Deliver(process, output);
        };
        var logFile = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(script)!)!, "backend.log");
        process.ErrorDataReceived += (_, line) => {
            if (line.Data is { Length: > 0 } err) AppendLog(logFile, err);
        };
        process.Exited += (_, _) => Deliver(process,
            "{\"fatal\":\"The catalog connection closed. Check backend.log in the Workbench data folder and try again.\"}");
        backend = process;
        if (!process.Start()) throw new InvalidOperationException("Could not start the catalog backend.");
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
    }

    private static void AppendLog(string logFile, string line)
    {
        lock (LogGate)
        {
            try
            {
                if (File.Exists(logFile) && new FileInfo(logFile).Length > 131_072)
                    File.Move(logFile, logFile + ".1", overwrite: true);
                File.AppendAllText(logFile, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {line}{Environment.NewLine}", Encoding.UTF8);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private void Deliver(Process from, string json)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke((Action)(() => {
                if (!IsDisposed && backend == from && browser.CoreWebView2 is { } web)
                    web.PostWebMessageAsJson(json);
            }));
        }
        catch (InvalidOperationException) { }
    }

    private void StopBackend()
    {
        var running = backend;
        backend = null;
        if (running is null) return;
        try { running.StandardInput.Close(); }
        catch (InvalidOperationException) { }
        running.Dispose();
    }
}
