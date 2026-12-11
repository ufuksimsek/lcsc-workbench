using System.IO;
using System.Text.Json;
using PCB;

namespace CSharpPlugin;

internal static class PcbRuleApplier
{
    private static readonly int[] CopperClearanceObjects = [
        (int)TObjectClearanceId.eObjectClearanceID_Arc,
        (int)TObjectClearanceId.eObjectClearanceID_Track,
        (int)TObjectClearanceId.eObjectClearanceID_SMDPad,
        (int)TObjectClearanceId.eObjectClearanceID_THPad,
        (int)TObjectClearanceId.eObjectClearanceID_Via,
        (int)TObjectClearanceId.eObjectClearanceID_Fill,
        (int)TObjectClearanceId.eObjectClearanceID_Poly,
        (int)TObjectClearanceId.eObjectClearanceID_Region,
        (int)TObjectClearanceId.eObjectClearanceID_Text,
    ];

    private static readonly TV6_Layer[] MidLayers = [
        TV6_Layer.eV6_MidLayer1, TV6_Layer.eV6_MidLayer2, TV6_Layer.eV6_MidLayer3,
        TV6_Layer.eV6_MidLayer4, TV6_Layer.eV6_MidLayer5, TV6_Layer.eV6_MidLayer6,
        TV6_Layer.eV6_MidLayer7, TV6_Layer.eV6_MidLayer8, TV6_Layer.eV6_MidLayer9,
        TV6_Layer.eV6_MidLayer10, TV6_Layer.eV6_MidLayer11, TV6_Layer.eV6_MidLayer12,
        TV6_Layer.eV6_MidLayer13, TV6_Layer.eV6_MidLayer14, TV6_Layer.eV6_MidLayer15,
        TV6_Layer.eV6_MidLayer16, TV6_Layer.eV6_MidLayer17, TV6_Layer.eV6_MidLayer18,
        TV6_Layer.eV6_MidLayer19, TV6_Layer.eV6_MidLayer20, TV6_Layer.eV6_MidLayer21,
        TV6_Layer.eV6_MidLayer22, TV6_Layer.eV6_MidLayer23, TV6_Layer.eV6_MidLayer24,
        TV6_Layer.eV6_MidLayer25, TV6_Layer.eV6_MidLayer26, TV6_Layer.eV6_MidLayer27,
        TV6_Layer.eV6_MidLayer28, TV6_Layer.eV6_MidLayer29, TV6_Layer.eV6_MidLayer30,
    ];

    public sealed record ApplyResult(string BoardName, int AppliedCount, int RemovedCount);

    public static ApplyResult Apply(JsonElement options, JsonElement values, bool replaceAll)
    {
        var pcbServer = PCB.GlobalVars.PCBServer
            ?? throw new InvalidOperationException("Altium PCB server is not available.");
        if (pcbServer.GetCurrentPCBBoard() is not IPCB_Board board)
            throw new InvalidOperationException("Open and focus a .PcbDoc in Altium before applying rules.");

        var boardFile = board.GetState_FileName() ?? "";
        if (boardFile.EndsWith(".PcbLib", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Switch from PcbLib to a .PcbDoc before applying PCB rules.");

        int layers = GetInt(options, "layers", 4);
        string outerCopper = GetStr(options, "outerCopper", "1");
        string precision = GetStr(options, "precision", "recommended");
        string edgeType = GetStr(options, "edgeType", "routed");
        string tag = $"JLCPCB {layers}L{(layers >= 6 ? "+" : "")} {outerCopper}oz ({precision})";

        double outerClr = GetDouble(values, "outerClearanceMm", 0.127);
        double innerClr = GetDouble(values, "innerClearanceMm", outerClr);
        double smdClr = GetDouble(values, "smdPadClearanceMm", outerClr);
        double thClr = GetDouble(values, "thPadClearanceMm", outerClr);
        double viaClr = GetDouble(values, "viaClearanceMm", outerClr);
        double copClr = GetDouble(values, "copperClearanceMm", outerClr);
        double holeClr = GetDouble(values, "holeClearanceMm", 0.25);

        double outerMinW = GetDouble(values, "outerMinWidthMm", 0.127);
        double outerPrefW = GetDouble(values, "outerPrefWidthMm", 0.20);
        double outerMaxW = GetDouble(values, "outerMaxWidthMm", 25.4);
        double innerMinW = GetDouble(values, "innerMinWidthMm", outerMinW);
        double innerPrefW = GetDouble(values, "innerPrefWidthMm", outerPrefW);

        bool includePowerW = GetBool(values, "includePowerWidthRule", true);
        double powerMinW = GetDouble(values, "powerMinWidthMm", 0.30);
        double powerPrefW = GetDouble(values, "powerPrefWidthMm", 0.50);
        double powerMaxW = GetDouble(values, "powerMaxWidthMm", 25.4);

        double minViaHole = GetDouble(values, "minViaHoleMm", 0.20);
        double minViaDia = GetDouble(values, "minViaDiaMm", 0.45);
        double prefViaHole = GetDouble(values, "prefViaHoleMm", 0.30);
        double prefViaDia = GetDouble(values, "prefViaDiaMm", 0.50);

        double diffMinGap = GetDouble(values, "diffMinGapMm", outerClr);
        double diffPrefGap = GetDouble(values, "diffPrefGapMm", outerClr);
        double diffMaxGap = GetDouble(values, "diffMaxGapMm", 0.635);
        string cornerStyle = GetStr(values, "cornerStyle", "45-Degree");
        string topology = GetStr(values, "topology", "Shortest");

        double planeClrVia = GetDouble(values, "planeClearanceViaMm", 0.20);
        double planeClrPth = GetDouble(values, "planeClearancePthMm", 0.30);
        string padConnectStyle = GetStr(values, "padConnectStyle", "Relief");
        bool includePowerPadDirect = GetBool(values, "includePowerPadDirect", true);
        double reliefW = GetDouble(values, "reliefWidthMm", 0.20);
        double reliefGap = GetDouble(values, "reliefAirgapMm", 0.20);
        int reliefEntries = int.TryParse(GetStr(values, "reliefEntries", "4"), out var re) ? re : 4;
        string reliefAngle = GetStr(values, "reliefAngle", "90 Angle");

        double maskExp = GetDouble(values, "maskExpansionMm", 0.05);
        double pasteExp = GetDouble(values, "pasteExpansionMm", 0.0);
        double maskSliver = GetDouble(values, "maskSliverMm", 0.10);

        double minHole = GetDouble(values, "minHoleMm", 0.20);
        double maxHole = GetDouble(values, "maxHoleMm", 6.30);
        double viaAnnular = GetDouble(values, "viaAnnularRingMm", 0.075);
        double pthAnnular = GetDouble(values, "pthAnnularRingMm", 0.20);
        double viaH2H = GetDouble(values, "viaHoleToHoleMm", 0.25);
        double padH2H = GetDouble(values, "padHoleToHoleMm", 0.45);
        double silkToMask = GetDouble(values, "silkToMaskMm", 0.15);
        double silkToSilk = GetDouble(values, "silkToSilkMm", 0.15);
        double boardEdge = GetDouble(values, "boardOutlineMm", 0.20);

        double compClr = GetDouble(values, "componentClearanceMm", 0.20);
        double maxHeight = GetDouble(values, "maxHeightMm", 25.4);
        bool allowShort = GetBool(values, "allowShortCircuit", false);
        bool includeTp = GetBool(values, "includeTestpointRules", true);
        double tpMin = GetDouble(values, "testpointMinSizeMm", 1.0);
        double tpPref = GetDouble(values, "testpointPrefSizeMm", 1.2);

        int removed = 0;
        int applied = 0;

        pcbServer.PreProcess();
        try
        {
            // 1. Remove previously applied JLCPCB_* rules (or all existing rules when replaceAll is checked)
            var toRemove = new List<IPCB_Rule>();
            var iterObj = board.Internal_BoardIterator_Create();
            if (iterObj is IPCB_BoardIterator iter)
            {
                try
                {
                    iter.AddFilter_ObjectSet(new SingleBitTransportSet((int)TObjectId.eRuleObject));
                    iter.AddFilter_AllLayers();
                    var obj = iter.Internal_FirstPCBObject();
                    while (obj != null)
                    {
                        if (obj is IPCB_Rule existing)
                        {
                            var existingName = existing.GetState_Name() ?? "";
                            if (replaceAll || existingName.StartsWith("JLCPCB_", StringComparison.OrdinalIgnoreCase))
                                toRemove.Add(existing);
                        }
                        obj = iter.Internal_NextPCBObject();
                    }
                }
                finally
                {
                    board.BoardIterator_Destroy(ref iterObj);
                }
            }
            foreach (var oldRule in toRemove)
            {
                board.RemovePCBObject(oldRule);
                removed++;
            }

            IPCB_Rule Create(TRuleKind kind, string name, string comment,
                string scope1 = "All", string scope2 = "All",
                TNetScope netScope = TNetScope.eNetScope_AnyNet)
            {
                var rule = (IPCB_Rule)pcbServer.Internal_PCBRuleFactory((int)kind);
                rule.SetState_Name(name);
                rule.SetState_Comment(comment);
                rule.SetState_Scope1Expression(scope1);
                rule.SetState_Scope2Expression(scope2);
                rule.SetState_NetScope((int)netScope);
                rule.SetState_LayerKind((int)TRuleLayerKind.eRuleLayerKind_SameLayer);
                rule.SetState_DRCEnabled(true);
                rule.SetState_DefinedByLogicalDocument(false);
                return rule;
            }

            void Add(IPCB_Rule rule)
            {
                board.AddPCBObject(rule);
                applied++;
            }

            void ApplyClearanceMatrix(IPCB_ClearanceConstraint clr, double baseMm,
                double? smdMm, double? thMm, double? viaMm, double? copMm, double holeMm)
            {
                int baseCoord = MmToCoord(baseMm);
                clr.SetState_Gap(baseCoord);
                int holeCoord = MmToCoord(Math.Max(baseMm, holeMm));
                foreach (var o in CopperClearanceObjects)
                    clr.SetClearance_1(o, (int)TObjectClearanceId.eObjectClearanceID_Hole, holeCoord);

                if (smdMm.HasValue && smdMm.Value > baseMm + 1e-6)
                {
                    int c = MmToCoord(smdMm.Value);
                    clr.SetClearance_1((int)TObjectClearanceId.eObjectClearanceID_SMDPad,
                        (int)TObjectClearanceId.eObjectClearanceID_SMDPad, c);
                }
                if (thMm.HasValue && thMm.Value > baseMm + 1e-6)
                {
                    int c = MmToCoord(thMm.Value);
                    foreach (var o in new[] {
                        TObjectClearanceId.eObjectClearanceID_Arc, TObjectClearanceId.eObjectClearanceID_Track,
                        TObjectClearanceId.eObjectClearanceID_SMDPad, TObjectClearanceId.eObjectClearanceID_THPad,
                        TObjectClearanceId.eObjectClearanceID_Fill, TObjectClearanceId.eObjectClearanceID_Poly,
                        TObjectClearanceId.eObjectClearanceID_Region, TObjectClearanceId.eObjectClearanceID_Text
                    })
                        clr.SetClearance_1((int)o, (int)TObjectClearanceId.eObjectClearanceID_THPad, c);
                }
                if (viaMm.HasValue && viaMm.Value > baseMm + 1e-6)
                {
                    int c = MmToCoord(viaMm.Value);
                    foreach (var o in CopperClearanceObjects)
                        clr.SetClearance_1(o, (int)TObjectClearanceId.eObjectClearanceID_Via, c);
                }
                if (copMm.HasValue && copMm.Value > baseMm + 1e-6)
                {
                    int c = MmToCoord(copMm.Value);
                    foreach (var co in new[] {
                        TObjectClearanceId.eObjectClearanceID_Fill,
                        TObjectClearanceId.eObjectClearanceID_Poly,
                        TObjectClearanceId.eObjectClearanceID_Region
                    })
                    {
                        foreach (var o in CopperClearanceObjects)
                            clr.SetClearance_1(o, (int)co, c);
                    }
                }
            }

            // ── 1. Electrical ────────────────────────────────────────────────
            bool splitLayers = layers >= 4 && Math.Abs(outerClr - innerClr) > 1e-6;
            if (splitLayers)
            {
                var rOut = Create(TRuleKind.eRule_Clearance, "JLCPCB_Clearance_Outer",
                    $"{tag} outer layer clearance ({outerClr:0.###}mm)",
                    "OnTopLayer Or OnBottomLayer Or IsVia Or IsThruPin",
                    "OnTopLayer Or OnBottomLayer Or IsVia Or IsThruPin",
                    TNetScope.eNetScope_DifferentNetsOnly);
                if (rOut is IPCB_ClearanceConstraint cOut)
                    ApplyClearanceMatrix(cOut, outerClr, smdClr, thClr, viaClr, copClr, holeClr);
                Add(rOut);

                var rIn = Create(TRuleKind.eRule_Clearance, "JLCPCB_Clearance_Inner",
                    $"{tag} inner layer clearance ({innerClr:0.###}mm)",
                    "All", "All", TNetScope.eNetScope_DifferentNetsOnly);
                if (rIn is IPCB_ClearanceConstraint cIn)
                    ApplyClearanceMatrix(cIn, innerClr, null, thClr, viaClr, copClr, holeClr);
                Add(rIn);
            }
            else
            {
                var rClr = Create(TRuleKind.eRule_Clearance, "JLCPCB_Clearance",
                    $"{tag} copper clearance ({outerClr:0.###}mm)",
                    "All", "All", TNetScope.eNetScope_DifferentNetsOnly);
                if (rClr is IPCB_ClearanceConstraint cAll)
                    ApplyClearanceMatrix(cAll, outerClr, smdClr, thClr, viaClr, copClr, holeClr);
                Add(rClr);
            }

            var rShort = Create(TRuleKind.eRule_ShortCircuit, "JLCPCB_ShortCircuit", $"{tag} short-circuit check");
            if (rShort is IPCB_ShortCircuitConstraint sc) sc.SetState_Allowed(allowShort);
            Add(rShort);

            Add(Create(TRuleKind.eRule_BrokenNets, "JLCPCB_UnRoutedNet", $"{tag} unrouted net check"));
            Add(Create(TRuleKind.eRule_ModifiedPolygon, "JLCPCB_UnpouredPolygon", $"{tag} modified polygon check"));

            // ── 2. Routing ───────────────────────────────────────────────────
            var topLayer = new V7_Layer(TV6_Layer.eV6_TopLayer);
            var botLayer = new V7_Layer(TV6_Layer.eV6_BottomLayer);

            if (includePowerW)
            {
                var rPow = Create(TRuleKind.eRule_MaxMinWidth, "JLCPCB_Width_Power",
                    $"{tag} Power net class width ({powerMinW:0.###}-{powerPrefW:0.###}mm)",
                    "InNetClass('Power')");
                if (rPow is IPCB_MaxMinWidthConstraint pw)
                {
                    int pMin = MmToCoord(powerMinW), pPref = MmToCoord(powerPrefW), pMax = MmToCoord(powerMaxW);
                    SetWidthAllLayers(pw, pMin, pPref, pMax, pMin, pPref, topLayer, botLayer);
                }
                Add(rPow);
            }

            var rW = Create(TRuleKind.eRule_MaxMinWidth, "JLCPCB_Width",
                $"{tag} track width (outer {outerMinW:0.###}mm, inner {innerMinW:0.###}mm)");
            if (rW is IPCB_MaxMinWidthConstraint wc)
            {
                SetWidthAllLayers(wc,
                    MmToCoord(outerMinW), MmToCoord(outerPrefW), MmToCoord(outerMaxW),
                    MmToCoord(innerMinW), MmToCoord(innerPrefW), topLayer, botLayer);
            }
            Add(rW);

            var rTopo = Create(TRuleKind.eRule_RoutingTopology, "JLCPCB_RoutingTopology", $"{tag} routing topology");
            if (rTopo is IPCB_RoutingTopologyRule topoRule)
                topoRule.SetState_Topology((int)MapTopology(topology));
            Add(rTopo);

            Add(Create(TRuleKind.eRule_RoutingPriority, "JLCPCB_RoutingPriority", $"{tag} routing priority"));

            var rCorner = Create(TRuleKind.eRule_RoutingCornerStyle, "JLCPCB_RoutingCorners", $"{tag} corner style");
            if (rCorner is IPCB_RoutingCornerStyleRule cr)
            {
                cr.SetState_Style((int)MapCorner(cornerStyle));
                cr.SetState_MinSetBack(MmToCoord(2.54));
                cr.SetState_MaxSetBack(MmToCoord(2.54));
            }
            Add(rCorner);

            var rVia = Create(TRuleKind.eRule_RoutingViaStyle, "JLCPCB_RoutingVias",
                $"{tag} via min {minViaHole:0.##}/{minViaDia:0.##}mm, pref {prefViaHole:0.##}/{prefViaDia:0.##}mm");
            if (rVia is IPCB_RoutingViaStyleRule vr)
            {
                vr.SetState_MinHoleWidth(MmToCoord(minViaHole));
                vr.SetState_MinWidth(MmToCoord(minViaDia));
                vr.SetState_PreferedHoleWidth(MmToCoord(prefViaHole));
                vr.SetState_PreferedWidth(MmToCoord(prefViaDia));
                vr.SetState_MaxHoleWidth(MmToCoord(maxHole));
                vr.SetState_MaxWidth(MmToCoord(maxHole + 0.30));
            }
            Add(rVia);

            var rDiff = Create(TRuleKind.eRule_DifferentialPairsRouting, "JLCPCB_DiffPairs", $"{tag} differential pairs");
            if (rDiff is IPCB_DifferentialPairsRoutingRule dr)
            {
                int dMin = MmToCoord(diffMinGap), dPref = MmToCoord(diffPrefGap), dMax = MmToCoord(diffMaxGap);
                int oMin = MmToCoord(outerMinW), oPref = MmToCoord(outerPrefW), oMax = MmToCoord(outerMaxW);
                int iMin = MmToCoord(innerMinW), iPref = MmToCoord(innerPrefW);
                dr.SetState_MinGap(topLayer, dMin); dr.SetState_PreferedGap(topLayer, dPref); dr.SetState_MaxGap(topLayer, dMax);
                dr.SetState_MinWidth(topLayer, oMin); dr.SetState_PreferedWidth(topLayer, oPref); dr.SetState_MaxWidth(topLayer, oMax);
                dr.SetState_MinGap(botLayer, dMin); dr.SetState_PreferedGap(botLayer, dPref); dr.SetState_MaxGap(botLayer, dMax);
                dr.SetState_MinWidth(botLayer, oMin); dr.SetState_PreferedWidth(botLayer, oPref); dr.SetState_MaxWidth(botLayer, oMax);
                int idMin = MmToCoord(layers >= 4 ? Math.Min(diffMinGap, innerClr) : diffMinGap);
                foreach (var mid in MidLayers)
                {
                    var ml = new V7_Layer(mid);
                    dr.SetState_MinGap(ml, idMin); dr.SetState_PreferedGap(ml, Math.Max(idMin, dPref)); dr.SetState_MaxGap(ml, dMax);
                    dr.SetState_MinWidth(ml, iMin); dr.SetState_PreferedWidth(ml, iPref); dr.SetState_MaxWidth(ml, oMax);
                }
                dr.SetState_MaxUncoupledLength(MmToCoord(12.7));
            }
            Add(rDiff);

            // ── 3. Mask ──────────────────────────────────────────────────────
            var rMask = Create(TRuleKind.eRule_SolderMaskExpansion, "JLCPCB_SolderMaskExpansion",
                $"{tag} soldermask expansion ({maskExp:0.##}mm)");
            if (rMask is IPCB_SolderMaskExpansionRule sm) sm.SetState_Expansion(MmToCoord(maskExp));
            Add(rMask);

            var rPaste = Create(TRuleKind.eRule_PasteMaskExpansion, "JLCPCB_PasteMaskExpansion",
                $"{tag} paste mask expansion ({pasteExp:0.##}mm)");
            if (rPaste is IPCB_PasteMaskExpansionRule pm) pm.SetState_Expansion(MmToCoord(pasteExp));
            Add(rPaste);

            // ── 4. Plane & Polygon ───────────────────────────────────────────
            var pStyle = padConnectStyle == "Direct"
                ? TPlaneConnectStyle.eDirectConnectToPlane
                : TPlaneConnectStyle.eReliefConnectToPlane;
            var pAngle = reliefAngle.StartsWith("45", StringComparison.Ordinal)
                ? TPolygonReliefAngle.ePolygonReliefAngle_45
                : TPolygonReliefAngle.ePolygonReliefAngle_90;

            if (includePowerPadDirect)
            {
                var rPcp = Create(TRuleKind.eRule_PowerPlaneConnectStyle, "JLCPCB_PlaneConnectPowerPads",
                    $"{tag} direct plane connect for PowerPads", "InPadClass('PowerPads')");
                if (rPcp is IPCB_PowerPlaneConnectStyleRule pcp)
                {
                    pcp.SetState_PlaneConnectStyle((int)TPlaneConnectStyle.eDirectConnectToPlane);
                    pcp.SetState_ReliefExpansion(MmToCoord(planeClrPth));
                    pcp.SetState_ReliefEntries(reliefEntries);
                    pcp.SetState_ReliefConductorWidth(MmToCoord(reliefW));
                    pcp.SetState_ReliefAirGap(MmToCoord(reliefGap));
                }
                Add(rPcp);
            }

            var rPc = Create(TRuleKind.eRule_PowerPlaneConnectStyle, "JLCPCB_PlaneConnect", $"{tag} plane connect style");
            if (rPc is IPCB_PowerPlaneConnectStyleRule pc)
            {
                pc.SetState_PlaneConnectStyle((int)pStyle);
                pc.SetState_ReliefExpansion(MmToCoord(planeClrPth));
                pc.SetState_ReliefEntries(reliefEntries);
                pc.SetState_ReliefConductorWidth(MmToCoord(reliefW));
                pc.SetState_ReliefAirGap(MmToCoord(reliefGap));
            }
            Add(rPc);

            var rPclPth = Create(TRuleKind.eRule_PowerPlaneClearance, "JLCPCB_PlaneClearance_PTH",
                $"{tag} inner plane clearance to PTH ({planeClrPth:0.##}mm)", "IsPad");
            if (rPclPth is IPCB_PowerPlaneClearanceRule pcl1) pcl1.SetState_Clearance(MmToCoord(planeClrPth));
            Add(rPclPth);

            var rPcl = Create(TRuleKind.eRule_PowerPlaneClearance, "JLCPCB_PlaneClearance",
                $"{tag} inner plane clearance ({planeClrVia:0.##}mm)");
            if (rPcl is IPCB_PowerPlaneClearanceRule pcl2) pcl2.SetState_Clearance(MmToCoord(planeClrVia));
            Add(rPcl);

            if (includePowerPadDirect)
            {
                var rPolP = Create(TRuleKind.eRule_PolygonConnectStyle, "JLCPCB_PolygonConnectPowerPads",
                    $"{tag} direct polygon connect for PowerPads", "All", "(InPadClass('PowerPads'))");
                if (rPolP is IPCB_PolygonConnectStyleRule pp)
                {
                    pp.SetState_ConnectStyle((int)TPlaneConnectStyle.eDirectConnectToPlane);
                    pp.SetState_PolygonReliefAngle((int)pAngle);
                    pp.SetState_ReliefEntries(reliefEntries);
                    pp.SetState_ReliefConductorWidth(MmToCoord(reliefW));
                    pp.SetState_ReliefAirGap(MmToCoord(reliefGap));
                }
                Add(rPolP);
            }

            var rPol = Create(TRuleKind.eRule_PolygonConnectStyle, "JLCPCB_PolygonConnect", $"{tag} polygon connect style");
            if (rPol is IPCB_PolygonConnectStyleRule pol)
            {
                pol.SetState_ConnectStyle((int)pStyle);
                pol.SetState_PolygonReliefAngle((int)pAngle);
                pol.SetState_ReliefEntries(reliefEntries);
                pol.SetState_ReliefConductorWidth(MmToCoord(reliefW));
                pol.SetState_ReliefAirGap(MmToCoord(reliefGap));
            }
            Add(rPol);

            // ── 5. Manufacturing ─────────────────────────────────────────────
            var rArVia = Create(TRuleKind.eRule_MinimumAnnularRing, "JLCPCB_AnnularRing_Via",
                $"{tag} via annular ring ({viaAnnular:0.###}mm)", "IsVia");
            if (rArVia is IPCB_MinimumAnnularRing ar1) ar1.SetState_Minimum(MmToCoord(viaAnnular));
            Add(rArVia);

            var rArPth = Create(TRuleKind.eRule_MinimumAnnularRing, "JLCPCB_AnnularRing_PTH",
                $"{tag} PTH pad annular ring ({pthAnnular:0.###}mm)");
            if (rArPth is IPCB_MinimumAnnularRing ar2) ar2.SetState_Minimum(MmToCoord(pthAnnular));
            Add(rArPth);

            var rHole = Create(TRuleKind.eRule_MaxMinHoleSize, "JLCPCB_HoleSize",
                $"{tag} drill hole size {minHole:0.##}-{maxHole:0.#}mm");
            if (rHole is IPCB_MaxMinHoleSizeConstraint hs)
            {
                hs.SetState_AbsoluteValues(true);
                hs.SetState_MinLimit(MmToCoord(minHole));
                hs.SetState_MaxLimit(MmToCoord(maxHole));
            }
            Add(rHole);

            var rLp = Create(TRuleKind.eRule_LayerPair, "JLCPCB_LayerPairs", $"{tag} enforce layer pairs");
            if (rLp is IPCB_LayerPairsRule lp) lp.SetState_EnforceLayerPairs(true);
            Add(rLp);

            var rH2hVia = Create(TRuleKind.eRule_HoleToHoleClearance, "JLCPCB_HoleToHole_Via",
                $"{tag} via hole-to-hole ({viaH2H:0.##}mm)", "IsVia", "IsVia");
            if (rH2hVia is IPCB_HoleToHoleClearanceRule hh1)
            {
                hh1.SetState_Gap(MmToCoord(viaH2H));
                hh1.SetState_AllowStackedMicroVias(false);
            }
            Add(rH2hVia);

            var rH2hPad = Create(TRuleKind.eRule_HoleToHoleClearance, "JLCPCB_HoleToHole_Pad",
                $"{tag} pad hole-to-hole ({padH2H:0.##}mm)");
            if (rH2hPad is IPCB_HoleToHoleClearanceRule hh2)
            {
                hh2.SetState_Gap(MmToCoord(padH2H));
                hh2.SetState_AllowStackedMicroVias(false);
            }
            Add(rH2hPad);

            var rSliver = Create(TRuleKind.eRule_MinimumSolderMaskSliver, "JLCPCB_SolderMaskBridge",
                $"{tag} min soldermask dam ({maskSliver:0.##}mm)");
            if (rSliver is IPCB_MinimumSolderMaskSliverRule sl) sl.SetState_MinSolderMaskSliver(MmToCoord(maskSliver));
            Add(rSliver);

            var rSilkM = Create(TRuleKind.eRule_SilkToSolderMaskClearance, "JLCPCB_SilkToMask",
                $"{tag} silkscreen to pad ({silkToMask:0.##}mm)", "IsPad");
            if (rSilkM is IPCB_SilkToSolderMaskClearanceRule smr)
            {
                smr.SetState_SilkToMaskGap(MmToCoord(silkToMask));
                smr.SetState_IsClearanceToExposedCopper(true);
            }
            Add(rSilkM);

            var rSilkS = Create(TRuleKind.eRule_SilkToSilkClearance, "JLCPCB_SilkToSilk",
                $"{tag} silkscreen to silkscreen ({silkToSilk:0.##}mm)");
            if (rSilkS is IPCB_SilkToSilkClearanceRule ssr) ssr.SetState_SilkToSilkClearance(MmToCoord(silkToSilk));
            Add(rSilkS);

            var rAnt = Create(TRuleKind.eRule_NetAntennae, "JLCPCB_NetAntennae", $"{tag} net antennae check");
            if (rAnt is IPCB_CheckNetAntennaeRule ant) ant.SetState_NetAntennaeTolerance(0);
            Add(rAnt);

            var rEdge = Create(TRuleKind.eRule_BoardOutlineClearance, "JLCPCB_BoardOutline",
                $"{tag} board outline ({edgeType}: {boardEdge:0.##}mm)",
                "All", "All", TNetScope.eNetScope_DifferentNetsOnly);
            if (rEdge is IPCB_ClearanceConstraint edgeClr)
                edgeClr.SetState_Gap(MmToCoord(boardEdge));
            Add(rEdge);

            // ── 6. Placement & Testpoint ─────────────────────────────────────
            var rComp = Create(TRuleKind.eRule_ComponentClearance, "JLCPCB_ComponentClearance",
                $"{tag} component clearance ({compClr:0.##}mm)");
            if (rComp is IPCB_ComponentClearanceConstraint cc)
            {
                cc.SetState_Gap(MmToCoord(compClr));
                cc.SetState_VerticalGap(MmToCoord(compClr));
                cc.SetState_CollisionCheckMode((int)TComponentCollisionCheckMode.eComponentBodyCheck);
                cc.SetState_ShowDistances(true);
            }
            Add(rComp);

            var rHeight = Create(TRuleKind.eRule_MaxMinHeight, "JLCPCB_Height",
                $"{tag} max component height ({maxHeight:0.#}mm)");
            if (rHeight is IPCB_MaxMinHeightConstraint hc)
            {
                hc.SetState_MinHeight(0);
                hc.SetState_MaxHeight(MmToCoord(maxHeight));
                hc.SetState_PreferedHeight(MmToCoord(Math.Min(12.7, maxHeight)));
            }
            Add(rHeight);

            if (includeTp)
            {
                int tpMinC = MmToCoord(tpMin), tpPrefC = MmToCoord(Math.Max(tpMin, tpPref)), tpMaxC = MmToCoord(Math.Max(2.54, tpPref + 1.0));
                foreach (var (kind, name) in new[] {
                    (TRuleKind.eRule_TestPointStyle, "JLCPCB_FabricationTestpoint"),
                    (TRuleKind.eRule_AssyTestPointStyle, "JLCPCB_AssemblyTestpoint")
                })
                {
                    var rTp = Create(kind, name, $"{tag} testpoint style");
                    if (rTp is IPCB_TestPointStyleRule tpr)
                    {
                        tpr.SetState_MinSize(tpMinC);
                        tpr.SetState_PreferedSize(tpPrefC);
                        tpr.SetState_MaxSize(tpMaxC);
                        tpr.SetState_TestpointUnderComponent(true);
                    }
                    Add(rTp);
                }
            }

            board.ViewManager_FullUpdate();
            board.GraphicallyInvalidate();
        }
        finally
        {
            pcbServer.PostProcess();
        }

        var displayName = string.IsNullOrWhiteSpace(boardFile) ? "Active PcbDoc" : Path.GetFileName(boardFile);
        return new ApplyResult(displayName, applied, removed);
    }

    private static void SetWidthAllLayers(
        IPCB_MaxMinWidthConstraint wc,
        int outerMin, int outerPref, int outerMax,
        int innerMin, int innerPref,
        IV7_Layer topLayer, IV7_Layer botLayer)
    {
        wc.SetState_MinWidth(topLayer, outerMin);
        wc.SetState_FavoredWidth(topLayer, outerPref);
        wc.SetState_MaxWidth(topLayer, outerMax);
        wc.SetState_MinWidth(botLayer, outerMin);
        wc.SetState_FavoredWidth(botLayer, outerPref);
        wc.SetState_MaxWidth(botLayer, outerMax);
        foreach (var mid in MidLayers)
        {
            var ml = new V7_Layer(mid);
            wc.SetState_MinWidth(ml, innerMin);
            wc.SetState_FavoredWidth(ml, innerPref);
            wc.SetState_MaxWidth(ml, outerMax);
        }
    }

    private static TCornerStyle MapCorner(string style) => style switch {
        "90-Degree" => TCornerStyle.eCornerStyle_90,
        "Rounded" => TCornerStyle.eCornerStyle_Round,
        _ => TCornerStyle.eCornerStyle_45,
    };

    private static TNetTopology MapTopology(string topo) => topo switch {
        "Horizontal" => TNetTopology.eNetTopology_Horizontal,
        "Vertical" => TNetTopology.eNetTopology_Vertical,
        "DaisyChainSimple" => TNetTopology.eNetTopology_DaisyChain_Simple,
        "DaisyChainMidDriven" => TNetTopology.eNetTopology_DaisyChain_MidDriven,
        "Starburst" => TNetTopology.eNetTopology_Starburst,
        _ => TNetTopology.eNetTopology_Shortest,
    };

    private static int MmToCoord(double mm) => (int)Math.Round(mm / 0.0254 * 10000.0);

    private static double GetDouble(JsonElement el, string prop, double fallback) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var p) && p.TryGetDouble(out var v) ? v : fallback;

    private static int GetInt(JsonElement el, string prop, int fallback) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var p) && p.TryGetInt32(out var v) ? v : fallback;

    private static bool GetBool(JsonElement el, string prop, bool fallback) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var p) && p.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? p.GetBoolean()
            : fallback;

    private static string GetStr(JsonElement el, string prop, string fallback) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var p) && p.GetString() is { Length: > 0 } s ? s : fallback;

    private sealed class SingleBitTransportSet(int bit) : DXP.ITransportSet
    {
        public void GetData(out int d0, out int d1, out int d2, out int d3, out int d4, out int d5, out int d6, out int d7)
        {
            d0 = d1 = d2 = d3 = d4 = d5 = d6 = d7 = 0;
            if (bit >= 0 && bit < 32) d0 = 1 << bit;
        }
        public void SetData(int d0, int d1, int d2, int d3, int d4, int d5, int d6, int d7) { }
    }
}
