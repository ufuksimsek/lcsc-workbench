using System.Diagnostics;
using System.IO;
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
        "summary", "settings", "installed", "keys", "search", "facet", "live", "photos", "model3d", "add", "place", "remove", "refresh", "rules", "stackup"
    ];
    private readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    private readonly Label status = new() {
        Dock = DockStyle.Fill, TextAlign = System.Drawing.ContentAlignment.MiddleCenter,
        Text = "Opening LCSC Workbench…", ForeColor = System.Drawing.Color.Gainsboro
    };
    private static readonly object LogGate = new();
    private Process? backend;
    private bool initialized;
    private readonly System.Windows.Forms.Timer docContextTimer = new() { Interval = 1200 };
    private bool? lastPcbActive;
    private bool? lastStackupActive;
    private string? lastPcbFolder;

    public WorkbenchForm()
    {
        Text = "LCSC Workbench";
        BackColor = System.Drawing.Color.FromArgb(19, 32, 40);
        browser.Visible = false;
        Controls.Add(browser);
        Controls.Add(status);
        VisibleChanged += (_, _) => {
            if (Visible)
            {
                Initialize();
                docContextTimer.Start();
                PushDocumentContext(force: false);
            }
            else
            {
                docContextTimer.Stop();
            }
        };
        Enter += (_, _) => PushDocumentContext(force: false);
        docContextTimer.Tick += (_, _) => PushDocumentContext(force: false);
        Disposed += (_, _) => {
            docContextTimer.Stop();
            docContextTimer.Dispose();
            StopBackend();
        };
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
            lastPcbActive = null;
            lastStackupActive = null;
            lastPcbFolder = null;
            docContextTimer.Start();
            PushDocumentContext(force: false);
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
            uri.Host is "www.lcsc.com" or "assets.lcsc.com" or "assets.szlcsc.com" or "wmsc.lcsc.com" or "jlcpcb.com")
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
            if (action == "documentContext")
            {
                var (pcbActive, stackupActive, pcbFolder) = ReadDocumentContext();
                lastPcbActive = pcbActive;
                lastStackupActive = stackupActive;
                lastPcbFolder = pcbFolder;
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {
                    id, result = new { pcbActive, stackupActive, pcbFolder }
                }));
                return;
            }
            if (action == "pcbStackupInfo")
            {
                var info = PcbStackupApplier.GetActiveBoardInfo();
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {
                    id,
                    result = new {
                        available = info.Available,
                        boardName = info.BoardName,
                        boardPath = info.BoardPath,
                        currentLayers = info.CurrentLayers,
                    }
                }));
                return;
            }
            if (action == "applyPcbStackup")
            {
                var data = envelope.GetProperty("data");
                var text = data.TryGetProperty("stackupText", out var txtProp) ? (txtProp.GetString() ?? "") : "";
                var targetLayers = data.TryGetProperty("targetLayers", out var lProp) && lProp.TryGetInt32(out var tl) ? tl : 0;
                var layerSpecs = data.TryGetProperty("layerSpecs", out var specsProp) ? specsProp : default;
                var confirmed = data.TryGetProperty("confirmed", out var cProp) && cProp.ValueKind == JsonValueKind.True;
                var res = PcbStackupApplier.Apply(text, targetLayers, layerSpecs, confirmed);
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {
                    id,
                    result = new {
                        applied = res.Applied,
                        needsConfirm = res.NeedsConfirm,
                        boardName = res.BoardName,
                        currentLayers = res.CurrentLayers,
                        targetLayers = res.TargetLayers,
                        message = res.Message,
                    }
                }));
                return;
            }
            if (action == "applyPcbRules")
            {
                var data = envelope.GetProperty("data");
                var options = data.TryGetProperty("options", out var optProp) ? optProp : default;
                var values = data.TryGetProperty("values", out var valProp) ? valProp : default;
                var replaceAll = data.TryGetProperty("replaceAll", out var repProp) && repProp.ValueKind == JsonValueKind.True;
                var applied = PcbRuleApplier.Apply(options, values, replaceAll);
                browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {
                    id,
                    result = new {
                        boardName = applied.BoardName,
                        appliedCount = applied.AppliedCount,
                        removedCount = applied.RemovedCount,
                    }
                }));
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
            if (action == "saveFile")
            {
                var data = envelope.GetProperty("data");
                var initialDir = data.TryGetProperty("directory", out var dirProp) ? dirProp.GetString() : null;
                var fileName = data.TryGetProperty("fileName", out var nameProp) ? nameProp.GetString() : "JLCPCB.RUL";
                var title = data.TryGetProperty("title", out var titleProp) ? titleProp.GetString() : null;
                var filter = data.TryGetProperty("filter", out var filterProp) ? filterProp.GetString() : null;
                var defaultExt = data.TryGetProperty("defaultExt", out var extProp) ? extProp.GetString() : null;
                using var saver = new SaveFileDialog {
                    Title = string.IsNullOrWhiteSpace(title) ? "Save Altium Design Rules (.RUL)" : title,
                    Filter = string.IsNullOrWhiteSpace(filter) ? "Altium Design Rules (*.RUL)|*.RUL|All files (*.*)|*.*" : filter,
                    DefaultExt = string.IsNullOrWhiteSpace(defaultExt) ? "RUL" : defaultExt,
                    AddExtension = true,
                    OverwritePrompt = true,
                    FileName = string.IsNullOrWhiteSpace(fileName) ? "JLCPCB.RUL" : fileName,
                    InitialDirectory = !string.IsNullOrWhiteSpace(initialDir) && Directory.Exists(initialDir) ? initialDir : ""
                };
                var result = saver.ShowDialog(this) == DialogResult.OK ? saver.FileName : null;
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

    private static (bool PcbActive, bool StackupActive, string PcbFolder) ClassifyDocument(
        string? kind, string? fileName, IServerDocument? serverDoc = null)
    {
        var k = (kind ?? "").Trim();
        var rawPath = (fileName ?? "").Trim();
        var cleanPath = rawPath;
        var bracket = cleanPath.IndexOf('[');
        if (bracket > 0) cleanPath = cleanPath[..bracket].Trim();

        if (string.Equals(k, "SCH", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(k, "SCHLIB", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(k, "PCBLIB", StringComparison.OrdinalIgnoreCase) ||
            cleanPath.EndsWith(".PcbLib", StringComparison.OrdinalIgnoreCase))
            return (false, false, "");

        var isStackup = k.StartsWith("Lsm", StringComparison.OrdinalIgnoreCase) ||
                        k.Contains("STACK", StringComparison.OrdinalIgnoreCase) ||
                        cleanPath.EndsWith(".pcbstackup", StringComparison.OrdinalIgnoreCase) ||
                        cleanPath.EndsWith(".stackup", StringComparison.OrdinalIgnoreCase) ||
                        cleanPath.EndsWith(".stackupx", StringComparison.OrdinalIgnoreCase) ||
                        (rawPath.Contains(".PcbDoc", StringComparison.OrdinalIgnoreCase) &&
                         rawPath.Contains('['));
        var isPcb = !isStackup && (
            string.Equals(k, "PCB", StringComparison.OrdinalIgnoreCase) ||
            cleanPath.EndsWith(".PcbDoc", StringComparison.OrdinalIgnoreCase));

        var folder = "";
        if (isStackup && serverDoc is PCB.ILayerStackServerDocumentHelper helper)
        {
            try
            {
                if (helper.Internal_GetBoard() is PCB.IPCB_Board parentBoard)
                {
                    var parentPath = parentBoard.GetState_FileName() ?? "";
                    if (Path.IsPathRooted(parentPath))
                        folder = Path.GetDirectoryName(parentPath) ?? "";
                }
            }
            catch { }
        }
        if (folder.Length == 0 && (isPcb || isStackup) && Path.IsPathRooted(cleanPath))
            folder = Path.GetDirectoryName(cleanPath) ?? "";

        return (isPcb, isPcb || isStackup, folder);
    }

    private static (bool PcbActive, bool StackupActive, string PcbFolder) ReadDocumentContext()
    {
        try
        {
            var client = DXP.GlobalVars.Client;
            if (client?.GetCurrentView() is IServerDocumentView view &&
                view.GetOwnerDocument() is IServerDocument serverDoc)
            {
                return ClassifyDocument(serverDoc.GetKind(), serverDoc.GetFileName(), serverDoc);
            }
            if (client?.GetDXPWorkspace() is IWorkspace workspace &&
                workspace.DM_FocusedDocument() is IDocument focused)
            {
                return ClassifyDocument(focused.DM_DocumentKind(), focused.DM_FullPath());
            }
        }
        catch
        {
            // Ignore transient Altium COM state errors while switching tabs.
        }
        return (false, false, "");
    }

    private void PushDocumentContext(bool force)
    {
        if (IsDisposed || !Visible || browser.CoreWebView2 is not { } web) return;
        var (pcbActive, stackupActive, pcbFolder) = ReadDocumentContext();
        if (!force && lastPcbActive == pcbActive && lastStackupActive == stackupActive &&
            string.Equals(lastPcbFolder, pcbFolder, StringComparison.OrdinalIgnoreCase))
            return;
        lastPcbActive = pcbActive;
        lastStackupActive = stackupActive;
        lastPcbFolder = pcbFolder;
        web.PostWebMessageAsJson(JsonSerializer.Serialize(new {
            @event = "documentContext",
            pcbActive,
            stackupActive,
            pcbFolder
        }));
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
