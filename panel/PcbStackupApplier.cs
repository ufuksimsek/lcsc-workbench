using System.IO;
using System.Text;
using System.Text.Json;
using DXP;
using PCB;

namespace CSharpPlugin;

internal static class PcbStackupApplier
{
    public sealed record StackupInfo(bool Available, string BoardName, string BoardPath, int CurrentLayers);
    public sealed record ApplyResult(
        bool Applied,
        bool NeedsConfirm,
        string BoardName,
        int CurrentLayers,
        int TargetLayers,
        string Message
    );

    private sealed record LayerSpec(
        string Name,
        string Category,
        string Role,
        string Material,
        double ThicknessMm,
        double Dk,
        int CopperIndex
    );

    private static int MmToCoord(double mm) => (int)Math.Round(mm * 10_000_000.0 / 25.4);

    public static IPCB_Board? ResolveActiveBoard(out ILayerStackDocument? openLsmDoc)
    {
        openLsmDoc = null;
        try
        {
            var client = DXP.GlobalVars.Client;
            if (client?.GetCurrentView() is IServerDocumentView view &&
                view.GetOwnerDocument() is IServerDocument serverDoc)
            {
                var kind = (serverDoc.GetKind() ?? "").Trim();
                if (string.Equals(kind, "PCBLIB", StringComparison.OrdinalIgnoreCase))
                    return null;
                if (kind.StartsWith("Lsm", StringComparison.OrdinalIgnoreCase))
                {
                    if (serverDoc is ILayerStackDocument lsmDoc)
                        openLsmDoc = lsmDoc;
                    if (serverDoc is ILayerStackServerDocumentHelper helper)
                    {
                        try
                        {
                            if (helper.Internal_GetBoard() is IPCB_Board helperBoard)
                                return helperBoard;
                        }
                        catch
                        {
                            // Fall through to GetCurrentPCBBoard.
                        }
                    }
                }
            }
            if (PCB.GlobalVars.PCBServer?.GetCurrentPCBBoard() is IPCB_Board current)
            {
                var file = current.GetState_FileName() ?? "";
                if (!file.EndsWith(".PcbLib", StringComparison.OrdinalIgnoreCase))
                    return current;
            }
        }
        catch
        {
            // Ignore transient Altium COM errors.
        }
        return null;
    }

    private static ILayerStackDocument? FindOpenLsmDocumentForBoard(string boardPath)
    {
        if (string.IsNullOrWhiteSpace(boardPath)) return null;
        try
        {
            var client = DXP.GlobalVars.Client;
            if (client?.Internal_GetServerModuleByName("LayerStackManager") is not IServerModule lsmModule)
                return null;
            int count = lsmModule.GetDocumentCount();
            for (int i = 0; i < count; i++)
            {
                var docObj = lsmModule.Internal_GetDocuments(i);
                if (docObj is not IServerDocument sdoc) continue;
                var kind = (sdoc.GetKind() ?? "").Trim();
                if (!kind.StartsWith("Lsm", StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    if (docObj is ILayerStackServerDocumentHelper helper &&
                        helper.Internal_GetBoard() is IPCB_Board b &&
                        string.Equals(b.GetState_FileName(), boardPath, StringComparison.OrdinalIgnoreCase))
                    {
                        return (ILayerStackDocument)docObj;
                    }
                }
                catch { }
            }
        }
        catch { }
        return null;
    }

    public static int CountBoardCopperLayers(IPCB_Board board)
    {
        try
        {
            if (board.Internal_GetState_MasterStack() is IPCB_MasterLayerStack master)
            {
                int elec = CountLayersInClass(master, TLayerClassID.eLayerClass_Electrical);
                if (elec > 0) return elec;
            }
        }
        catch
        {
            // Fall through to V7 stack count.
        }
        try
        {
            if (board.Internal_GetState_LayerStack_V7() is IPCB_LayerStack_V7 v7)
            {
                int count = v7.LayersInStackCount();
                if (count > 0) return count;
                int sig = v7.SignalLayerCount();
                if (sig > 0) return sig;
            }
        }
        catch
        {
            // Ignore.
        }
        return 0;
    }

    public static StackupInfo GetActiveBoardInfo()
    {
        var board = ResolveActiveBoard(out _);
        if (board is null)
            return new StackupInfo(false, "", "", 0);
        var path = board.GetState_FileName() ?? "";
        var name = string.IsNullOrWhiteSpace(path) ? "Active PcbDoc" : Path.GetFileName(path);
        return new StackupInfo(true, name, path, CountBoardCopperLayers(board));
    }

    public static ApplyResult Apply(string stackupText, int targetLayers, JsonElement layerSpecsElement, bool confirmed)
    {
        var specs = ParseLayerSpecs(layerSpecsElement);
        if (specs.Count == 0 && string.IsNullOrWhiteSpace(stackupText))
            throw new InvalidOperationException("Stackup definition is empty.");

        var pcbServer = PCB.GlobalVars.PCBServer
            ?? throw new InvalidOperationException("Altium PCB server is not available.");
        var board = ResolveActiveBoard(out var openLsmDoc)
            ?? throw new InvalidOperationException("Open and focus a .PcbDoc (or its Layer Stack Manager tab) before applying a stackup.");

        var boardPath = board.GetState_FileName() ?? "";
        var boardName = string.IsNullOrWhiteSpace(boardPath) ? "Active PcbDoc" : Path.GetFileName(boardPath);
        int currentLayers = CountBoardCopperLayers(board);
        int actualTargetLayers = targetLayers > 0
            ? targetLayers
            : specs.Count(s => string.Equals(s.Category, "copper", StringComparison.OrdinalIgnoreCase));

        if (currentLayers > 0 && actualTargetLayers > 0 && actualTargetLayers < currentLayers && !confirmed)
        {
            return new ApplyResult(
                Applied: false,
                NeedsConfirm: true,
                BoardName: boardName,
                CurrentLayers: currentLayers,
                TargetLayers: actualTargetLayers,
                Message: $"{boardName} currently has {currentLayers} copper layers, but the selected stackup only has {actualTargetLayers} layers. Applying it will remove inner layers and may delete routing/planes on those layers."
            );
        }

        openLsmDoc ??= FindOpenLsmDocumentForBoard(boardPath);

        string? lsmError = null;
        string appliedVia = "";

        // Primary path: Altium's native Layer Stack Manager document loader (LoadFromFile + ApplyToPcb).
        // This updates Altium's full LSM2/V9 stackup model (including same-layer-count thickness/weight changes and outer 2oz copper).
        if (!string.IsNullOrWhiteSpace(stackupText) && !string.IsNullOrWhiteSpace(boardPath))
        {
            appliedVia = TryApplyViaLayerStackManager(boardPath, openLsmDoc, stackupText, out lsmError);
        }

        // Fallback path (e.g. unsaved .PcbDoc or if LSM document API is unavailable).
        if (string.IsNullOrEmpty(appliedVia))
        {
            if (specs.Count == 0)
                throw new InvalidOperationException(lsmError ?? "Could not apply stackup via Layer Stack Manager.");

            if (board.Internal_GetState_MasterStack() is not IPCB_MasterLayerStack master)
                throw new InvalidOperationException("Could not access the active PCB Master Layer Stack.");

            pcbServer.PreProcess();
            try
            {
                ApplyDirectToMasterStack(board, master, specs);
                RefreshBoardView(board);
            }
            finally
            {
                pcbServer.PostProcess();
            }

            if (openLsmDoc is not null && !string.IsNullOrWhiteSpace(boardPath))
            {
                try { openLsmDoc.LoadFromPcb(boardPath); } catch { }
            }
            appliedVia = "MasterStack";
        }
        else
        {
            RefreshBoardView(board);
        }

        int finalLayers = CountBoardCopperLayers(board);
        var (topName, botName, topCuMm) = ReadOuterCopperInfo(board);
        string cuNote = topCuMm > 0 ? $", {topCuMm:0.###} mm Cu" : "";
        string namesNote = !string.IsNullOrWhiteSpace(topName) && !string.IsNullOrWhiteSpace(botName)
            ? $" ({topName}–{botName}, {finalLayers}L{cuNote})"
            : $" ({finalLayers}L{cuNote})";
        string viaNote = appliedVia == "MasterStack"
            ? (string.IsNullOrWhiteSpace(lsmError) ? " [MasterStack]" : $" [MasterStack; LSM: {lsmError}]")
            : "";
        return new ApplyResult(
            Applied: true,
            NeedsConfirm: false,
            BoardName: boardName,
            CurrentLayers: currentLayers,
            TargetLayers: actualTargetLayers,
            Message: $"Applied {actualTargetLayers}-layer stackup{namesNote} to {boardName}{viaNote}."
        );
    }

    private static string TryApplyViaLayerStackManager(
        string boardPath,
        ILayerStackDocument? openLsmDoc,
        string stackupText,
        out string? error)
    {
        error = null;
        var errors = new List<string>();
        var tempFile = Path.Combine(Path.GetTempPath(), $"lcsc-workbench-{Guid.NewGuid():N}.stackup");
        try
        {
            File.WriteAllText(tempFile, stackupText, new UTF8Encoding(false));

            // Tier 1: If the board's [Stackup] tab is already open, load directly into it and push to PCB.
            if (openLsmDoc is not null)
            {
                try
                {
                    openLsmDoc.LoadFromFile(tempFile, (int)TLayerStackDocumentFormat.dfDefault);
                    openLsmDoc.ApplyToPcb(boardPath);
                    return "OpenLSM";
                }
                catch (Exception ex)
                {
                    errors.Add($"openLsm: {ex.Message}");
                }
            }

            var client = DXP.GlobalVars.Client;
            if (client is null)
            {
                error = "Altium DXP client is unavailable.";
                return "";
            }

            try { client.StartServer("LayerStackManager"); } catch { }

            // Tier 2: Open temporary .stackup silently via LayerStackManager (LsmDoc), apply to PCB, and close it.
            object? openedDoc = null;
            try
            {
                openedDoc = client.Internal_OpenDocumentShowOrHide("LsmDoc", tempFile, false);
                if (openedDoc is not null)
                {
                    var doc = (ILayerStackDocument)openedDoc;
                    doc.ApplyToPcb(boardPath);
                    if (openLsmDoc is not null)
                    {
                        try { openLsmDoc.LoadFromPcb(boardPath); } catch { }
                    }
                    return "LsmDoc";
                }
                errors.Add("OpenDocument(LsmDoc) returned null");
            }
            catch (Exception ex)
            {
                errors.Add($"LsmDoc: {ex.Message}");
            }
            finally
            {
                if (openedDoc is not null)
                {
                    try { client.CloseDocument(openedDoc); } catch { }
                }
            }

            // Tier 3: Try ILayerStackManager.Internal_CreateDocument on the LayerStackManager server module.
            try
            {
                var lsmModObj = client.Internal_GetServerModuleByName("LayerStackManager");
                if (lsmModObj is not null)
                {
                    var docObj = ((ILayerStackManager)lsmModObj).Internal_CreateDocument();
                    if (docObj is not null)
                    {
                        var doc = (ILayerStackDocument)docObj;
                        doc.LoadFromFile(tempFile, (int)TLayerStackDocumentFormat.dfDefault);
                        doc.ApplyToPcb(boardPath);
                        if (openLsmDoc is not null)
                        {
                            try { openLsmDoc.LoadFromPcb(boardPath); } catch { }
                        }
                        return "LsmMgr";
                    }
                }
            }
            catch (Exception ex)
            {
                errors.Add($"LsmMgr: {ex.Message}");
            }

            error = string.Join("; ", errors);
            return "";
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return "";
        }
        finally
        {
            try { File.Delete(tempFile); } catch { }
        }
    }

    private static void RefreshBoardView(IPCB_Board board)
    {
        try { board.SetState_DocumentHasChanged(); } catch { }
        try { board.ViewManager_UpdateLayerTabs(); } catch { }
        try { board.ViewManager_FullUpdate(); } catch { }
        try { board.Update_PCBGraphicalView(true, true); } catch { }
        try { board.GraphicallyInvalidate(); } catch { }
    }

    private static (string TopName, string BotName, double TopCopperMm) ReadOuterCopperInfo(IPCB_Board board)
    {
        try
        {
            if (board.Internal_GetState_MasterStack() is IPCB_MasterLayerStack master)
            {
                var elec = CollectLayers(master, TLayerClassID.eLayerClass_Electrical);
                if (elec.Count >= 2)
                {
                    double topMm = 0;
                    try
                    {
                        int coord = ((IPCB_ElectricalLayer)elec[0]).GetState_CopperThickness();
                        topMm = coord * 25.4 / 10_000_000.0;
                    }
                    catch { }
                    return (elec[0].GetState_LayerName() ?? "", elec[^1].GetState_LayerName() ?? "", topMm);
                }
            }
        }
        catch { }
        return ("", "", 0);
    }

    private static void ApplyDirectToMasterStack(IPCB_Board board, IPCB_MasterLayerStack master, List<LayerSpec> specs)
    {
        string step = "init";
        try
        {
            step = "solder-mask";
            var solderSpecs = specs.Where(s => s.Category == "solder").ToList();
            var topSolderSpec = solderSpecs.FirstOrDefault();
            var botSolderSpec = solderSpecs.Count > 1 ? solderSpecs[^1] : topSolderSpec;
            TryApplySolderMasks(master, topSolderSpec, botSolderSpec);

            step = "validate-specs";
            var bodySpecs = specs.Where(s => s.Category != "solder").ToList();
            if (bodySpecs.Count < 3 || bodySpecs[0].Category != "copper" || bodySpecs[^1].Category != "copper")
                throw new InvalidOperationException("Invalid stackup definition: expected top copper, dielectric core, and bottom copper.");

            var topCopperSpec = bodySpecs[0];
            var botCopperSpec = bodySpecs[^1];
            var innerSpecs = bodySpecs.Skip(1).Take(bodySpecs.Count - 2).ToList();

            step = "collect-physical";
            var physical = CollectLayers(master, TLayerClassID.eLayerClass_Physical);
            int topIdx = physical.FindIndex(IsTopCopper);
            int botIdx = physical.FindLastIndex(IsBottomCopper);
            if (topIdx < 0) topIdx = physical.FindIndex(IsCopperLayer);
            if (botIdx < 0) botIdx = physical.FindLastIndex(IsCopperLayer);
            if (topIdx < 0 || botIdx <= topIdx)
                throw new InvalidOperationException("Could not locate Top and Bottom copper layers on the active PCB.");

            var topCopper = physical[topIdx];
            var botCopper = physical[botIdx];

            step = "update-outer-copper";
            ApplyCopperProps(topCopper, topCopperSpec);
            ApplyCopperProps(botCopper, botCopperSpec);

            step = "classify-inner";
            var existingInner = physical.Skip(topIdx + 1).Take(botIdx - topIdx - 1).ToList();
            var existingInnerCopper = existingInner.Where(IsCopperLayer).ToList();
            var existingInnerDiels = existingInner.Where(IsDielectricLayer).ToList();

            step = "remove-old-inner-copper";
            foreach (var layer in existingInnerCopper)
            {
                master.RemoveLayer(layer);
            }

            step = "prune-extra-dielectrics";
            IPCB_LayerObject? anchorDiel = existingInnerDiels.Count > 0 ? existingInnerDiels[0] : null;
            for (int i = 1; i < existingInnerDiels.Count; i++)
            {
                master.RemoveLayer(existingInnerDiels[i]);
            }

            object? defaultSubstack = null;
            try
            {
                if (master.SubstackCount() > 0)
                    defaultSubstack = master.Internal_GetState_Substacks(0);
            }
            catch
            {
                // Single-stack boards may not expose explicit substacks.
            }

            var usedIds = CollectUsedLayerIds(master);
            var v7Helper = new V7_Layer();
            ulong nextMid = 1;
            ulong nextPlane = 1;
            ulong nextDiel = 1;

            IPCB_LayerObject cursor = topCopper;
            bool anchorUsed = false;

            foreach (var spec in innerSpecs)
            {
                if (spec.Category == "copper")
                {
                    step = $"create-copper:{spec.Name}";
                    bool isPlane = string.Equals(spec.Role, "INTERNAL_PLANE", StringComparison.OrdinalIgnoreCase);
                    IV7_Layer v7 = isPlane
                        ? AllocateUnusedLayer(() => v7Helper.InternalPlaneLayer(nextPlane++), usedIds, 16)
                        : AllocateUnusedLayer(() => v7Helper.MidLayer(nextMid++), usedIds, 30);

                    var createdObj = master.Internal_CreateLayer(v7)
                        ?? throw new InvalidOperationException($"Altium could not create inner copper layer {spec.Name}.");
                    var insertedObj = master.Internal_InsertBelow(cursor, createdObj) ?? createdObj;
                    if (defaultSubstack is not null)
                    {
                        try { master.EnableLayer(defaultSubstack, insertedObj); } catch { }
                    }
                    var copperLayer = (IPCB_LayerObject)insertedObj;
                    ApplyCopperProps(copperLayer, spec);
                    cursor = copperLayer;
                }
                else
                {
                    step = $"apply-dielectric:{spec.Name}";
                    var dielType = string.Equals(spec.Category, "prepreg", StringComparison.OrdinalIgnoreCase)
                        ? TDielectricType.ePrePreg
                        : TDielectricType.eCore;

                    if (!anchorUsed && anchorDiel is not null)
                    {
                        anchorUsed = true;
                        ApplyDielectricProps((IPCB_DielectricLayer)anchorDiel, spec.Name, dielType, spec.Material, spec.ThicknessMm, spec.Dk);
                        cursor = anchorDiel;
                    }
                    else
                    {
                        IV7_Layer v7 = AllocateUnusedLayer(() => v7Helper.DielectricLayer(nextDiel++), usedIds, 64);
                        var createdObj = master.Internal_CreateLayer(v7)
                            ?? throw new InvalidOperationException($"Altium could not create dielectric layer {spec.Name}.");
                        var insertedObj = master.Internal_InsertBelow(cursor, createdObj) ?? createdObj;
                        if (defaultSubstack is not null)
                        {
                            try { master.EnableLayer(defaultSubstack, insertedObj); } catch { }
                        }
                        ApplyDielectricProps((IPCB_DielectricLayer)insertedObj, spec.Name, dielType, spec.Material, spec.ThicknessMm, spec.Dk);
                        cursor = (IPCB_LayerObject)insertedObj;
                    }
                }
            }

            // Re-apply outer copper properties after inner layer edits and sync V7 stack objects so 2oz+ outer copper sticks.
            step = "sync-outer-copper";
            ApplyCopperProps(topCopper, topCopperSpec);
            ApplyCopperProps(botCopper, botCopperSpec);
            TrySyncOuterCopperOnV7Stack(board, topCopperSpec, botCopperSpec);
        }
        catch (Exception ex) when (ex is not InvalidOperationException)
        {
            throw new InvalidOperationException($"Stackup update failed at '{step}': {ex.Message}", ex);
        }
    }

    private static void TrySyncOuterCopperOnV7Stack(IPCB_Board board, LayerSpec topSpec, LayerSpec botSpec)
    {
        try
        {
            if (board.Internal_GetState_LayerStack_V7() is not IPCB_LayerStack_V7 v7Stack) return;
            if (v7Stack.Internal_FirstLayer() is IPCB_LayerObject first)
            {
                first.SetState_LayerName(topSpec.Name);
                ((IPCB_ElectricalLayer)first).SetState_CopperThickness(MmToCoord(topSpec.ThicknessMm));
            }
            if (v7Stack.Internal_LastLayer() is IPCB_LayerObject last)
            {
                last.SetState_LayerName(botSpec.Name);
                ((IPCB_ElectricalLayer)last).SetState_CopperThickness(MmToCoord(botSpec.ThicknessMm));
            }
        }
        catch { }
    }

    private static void TryApplySolderMasks(IPCB_MasterLayerStack master, LayerSpec? topSpec, LayerSpec? botSpec)
    {
        try
        {
            var solderLayers = CollectLayers(master, TLayerClassID.eLayerClass_SolderMask);
            if (solderLayers.Count > 0 && topSpec is not null)
            {
                try
                {
                    ApplyDielectricProps((IPCB_DielectricLayer)solderLayers[0], topSpec.Name,
                        TDielectricType.eSurfaceMaterial, topSpec.Material, topSpec.ThicknessMm, topSpec.Dk);
                }
                catch { }
            }
            if (solderLayers.Count > 1 && botSpec is not null)
            {
                try
                {
                    ApplyDielectricProps((IPCB_DielectricLayer)solderLayers[^1], botSpec.Name,
                        TDielectricType.eSurfaceMaterial, botSpec.Material, botSpec.ThicknessMm, botSpec.Dk);
                }
                catch { }
            }
        }
        catch
        {
            // Solder mask dielectric update is best-effort.
        }
    }

    private static IV7_Layer AllocateUnusedLayer(Func<V7_Layer> nextFactory, HashSet<uint> usedIds, int maxAttempts)
    {
        for (int i = 0; i < maxAttempts; i++)
        {
            var candidate = nextFactory();
            uint id = candidate.GetID();
            if (usedIds.Add(id))
                return candidate;
        }
        return nextFactory();
    }

    private static void ApplyCopperProps(IPCB_LayerObject layer, LayerSpec spec)
    {
        layer.SetState_LayerName(spec.Name);
        if (IsCopperLayer(layer))
        {
            ((IPCB_ElectricalLayer)layer).SetState_CopperThickness(MmToCoord(spec.ThicknessMm));
        }
        if (IsInternalPlaneLayer(layer))
        {
            ((IPCB_InternalPlane)layer).SetState_PullBackDistance(MmToCoord(0.4));
        }
    }

    private static void ApplyDielectricProps(
        IPCB_DielectricLayer layer,
        string name,
        TDielectricType type,
        string material,
        double thicknessMm,
        double dk)
    {
        layer.SetState_LayerName(name);
        layer.SetState_DielectricType((int)type);
        if (!string.IsNullOrWhiteSpace(material))
            layer.SetState_DielectricMaterial(material);
        layer.SetState_DielectricHeight(MmToCoord(thicknessMm));
        if (dk > 0)
            layer.SetState_DielectricConstant(dk);
    }

    private static V7_Layer? GetV7(IPCB_LayerObject layer)
    {
        try
        {
            var v7 = layer.Internal_V7_LayerID();
            return v7 is not null ? new V7_Layer(v7) : null;
        }
        catch { return null; }
    }

    private static bool IsTopCopper(IPCB_LayerObject layer) => GetV7(layer)?.IsTopLayer() == true;
    private static bool IsBottomCopper(IPCB_LayerObject layer) => GetV7(layer)?.IsBottomLayer() == true;
    private static bool IsCopperLayer(IPCB_LayerObject layer) => GetV7(layer)?.InElectricalLayers() == true;
    private static bool IsInternalPlaneLayer(IPCB_LayerObject layer) => GetV7(layer)?.IsInternalPlaneLayer() == true;
    private static bool IsDielectricLayer(IPCB_LayerObject layer) =>
        GetV7(layer) is { } v && (v.IsDielectricLayer() || v.InDielectricLayers()) && !v.InElectricalLayers();

    private static List<IPCB_LayerObject> CollectLayers(IPCB_MasterLayerStack master, TLayerClassID layerClass)
    {
        var list = new List<IPCB_LayerObject>();
        var obj = master.Internal_First((int)layerClass);
        int guard = 0;
        while (obj is IPCB_LayerObject layer && guard++ < 512)
        {
            list.Add(layer);
            obj = master.Internal_Next((int)layerClass, layer);
        }
        return list;
    }

    private static int CountLayersInClass(IPCB_MasterLayerStack master, TLayerClassID layerClass)
    {
        int count = 0;
        var obj = master.Internal_First((int)layerClass);
        int guard = 0;
        while (obj is not null && guard++ < 512)
        {
            count++;
            obj = master.Internal_Next((int)layerClass, obj);
        }
        return count;
    }

    private static HashSet<uint> CollectUsedLayerIds(IPCB_MasterLayerStack master)
    {
        var set = new HashSet<uint>();
        foreach (var layer in CollectLayers(master, TLayerClassID.eLayerClass_All))
        {
            var v7 = GetV7(layer);
            if (v7 is not null) set.Add(v7.GetID());
        }
        return set;
    }

    private static List<LayerSpec> ParseLayerSpecs(JsonElement root)
    {
        var list = new List<LayerSpec>();
        if (root.ValueKind != JsonValueKind.Array)
            return list;
        foreach (var item in root.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) continue;
            string name = item.TryGetProperty("name", out var n) ? (n.GetString() ?? "") : "";
            string category = item.TryGetProperty("category", out var c) ? (c.GetString() ?? "") : "";
            string role = item.TryGetProperty("role", out var r) ? (r.GetString() ?? "") : "";
            string material = item.TryGetProperty("material", out var m) ? (m.GetString() ?? "") : "";
            double thickness = item.TryGetProperty("thicknessMm", out var t) && t.TryGetDouble(out var td) ? td : 0.035;
            double dk = item.TryGetProperty("dk", out var d) && d.ValueKind == JsonValueKind.Number && d.TryGetDouble(out var dd) ? dd : 4.2;
            int copperIdx = item.TryGetProperty("copperIndex", out var ci) && ci.TryGetInt32(out var cid) ? cid : 0;
            list.Add(new LayerSpec(name, category, role, material, thickness, dk, copperIdx));
        }
        return list;
    }
}
