"""JLCPCB manufacturing capabilities and complete Altium Designer .RUL generator.

Values are derived from JLCPCB's official rigid FR-4 PCB manufacturing capabilities
(https://jlcpcb.com/capabilities/pcb-capabilities). Generates full Altium Designer
.RUL rule sets across Electrical, Routing, Mask, Plane, Testpoint, Manufacturing,
and Placement categories, with full custom overrides and DFM minimum limit checks.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

CAPABILITIES_SOURCE_URL = "https://jlcpcb.com/capabilities/pcb-capabilities"

LAYER_OPTIONS = (
    {"value": 1, "label": "1 Layer (FR-4)"},
    {"value": 2, "label": "2 Layers (FR-4)"},
    {"value": 4, "label": "4 Layers (FR-4)"},
    {"value": 6, "label": "6+ Layers (6–32L FR-4)"},
)

OUTER_COPPER_OPTIONS = (
    {"value": "1", "label": "1 oz (35 µm)", "layers": [1, 2, 4, 6]},
    {"value": "2", "label": "2 oz (70 µm)", "layers": [2, 4, 6]},
    {"value": "2.5", "label": "2.5 oz (2-layer)", "layers": [2]},
    {"value": "3.5", "label": "3.5 oz (2-layer)", "layers": [2]},
    {"value": "4.5", "label": "4.5 oz (2-layer)", "layers": [2]},
)

INNER_COPPER_OPTIONS = (
    {"value": "0.5", "label": "0.5 oz (Default)"},
    {"value": "1", "label": "1 oz"},
    {"value": "2", "label": "2 oz"},
)

PRECISION_OPTIONS = (
    {"value": "recommended", "label": "Recommended (No Extra Fee)"},
    {"value": "standard", "label": "Standard Min (No Extra Fee)"},
    {"value": "precision", "label": "Fine-Pitch / 0.15 mm Via (Extra Fee)"},
)

MASK_COLOR_OPTIONS = (
    {"value": "green", "label": "Green / Red / Blue / Yellow / Purple"},
    {"value": "black_white", "label": "Black / White (wider bridge)"},
)

EDGE_TYPE_OPTIONS = (
    {"value": "routed", "label": "CNC Routed / Mouse-Bites (0.20 mm)"},
    {"value": "vcut", "label": "V-Cut Panel (0.40 mm)"},
)

CLEARANCE_OBJECTS = (
    "ClearanceObj_Arc",
    "ClearanceObj_Track",
    "ClearanceObj_SMDPad",
    "ClearanceObj_THPad",
    "ClearanceObj_Via",
    "ClearanceObj_Fill",
    "ClearanceObj_Poly",
    "ClearanceObj_Region",
    "ClearanceObj_Text",
)

# Official JLCPCB hard minimum trace/space (mm) by (is_multilayer, copper_oz)
_TRACE_SPACE_MM = {
    (False, "1"): 0.10,
    (False, "2"): 0.16,
    (False, "2.5"): 0.20,
    (False, "3.5"): 0.25,
    (False, "4.5"): 0.30,
    (True, "0.5"): 0.09,
    (True, "1"): 0.09,
    (True, "2"): 0.15,
}

# Numeric parameter bounds: key -> (min_allowed, max_allowed)
_NUMERIC_BOUNDS: dict[str, tuple[float, float]] = {
    # Electrical clearance (mm)
    "outerClearanceMm": (0.05, 5.0),
    "innerClearanceMm": (0.05, 5.0),
    "smdPadClearanceMm": (0.05, 5.0),
    "thPadClearanceMm": (0.05, 5.0),
    "viaClearanceMm": (0.05, 5.0),
    "copperClearanceMm": (0.05, 5.0),
    "holeClearanceMm": (0.05, 5.0),
    # Routing width (mm)
    "outerMinWidthMm": (0.05, 25.0),
    "outerPrefWidthMm": (0.05, 25.0),
    "outerMaxWidthMm": (0.10, 100.0),
    "innerMinWidthMm": (0.05, 25.0),
    "innerPrefWidthMm": (0.05, 25.0),
    "powerMinWidthMm": (0.10, 25.0),
    "powerPrefWidthMm": (0.10, 25.0),
    "powerMaxWidthMm": (0.20, 100.0),
    # Diff pairs (mm)
    "diffMinGapMm": (0.05, 5.0),
    "diffPrefGapMm": (0.05, 5.0),
    "diffMaxGapMm": (0.05, 10.0),
    # Vias & Drilling (mm)
    "minViaHoleMm": (0.10, 6.0),
    "minViaDiaMm": (0.20, 10.0),
    "prefViaHoleMm": (0.10, 6.0),
    "prefViaDiaMm": (0.20, 10.0),
    "minHoleMm": (0.10, 6.0),
    "maxHoleMm": (0.50, 20.0),
    "viaAnnularRingMm": (0.03, 2.0),
    "pthAnnularRingMm": (0.05, 2.0),
    "viaHoleToHoleMm": (0.10, 5.0),
    "padHoleToHoleMm": (0.10, 5.0),
    # Plane & Polygon (mm)
    "planeClearanceViaMm": (0.05, 5.0),
    "planeClearancePthMm": (0.05, 5.0),
    "reliefWidthMm": (0.05, 5.0),
    "reliefAirgapMm": (0.05, 5.0),
    # Mask & Silk (mm)
    "maskExpansionMm": (0.0, 0.50),
    "pasteExpansionMm": (-0.25, 0.25),
    "maskSliverMm": (0.0, 1.0),
    "silkToMaskMm": (0.0, 2.0),
    "silkToSilkMm": (0.0, 2.0),
    # Board & Placement & Testpoint (mm)
    "boardOutlineMm": (0.10, 5.0),
    "componentClearanceMm": (0.0, 5.0),
    "maxHeightMm": (1.0, 200.0),
    "testpointMinSizeMm": (0.30, 5.0),
    "testpointPrefSizeMm": (0.40, 5.0),
}

_BOOL_KEYS = {
    "ignorePadToPadInFootprint",
    "includePowerWidthRule",
    "includePowerPadDirect",
    "includeFanoutRules",
    "includeTestpointRules",
    "directConnectVias",
    "allowShortCircuit",
}

_ENUM_OPTIONS = {
    "cornerStyle": ("45-Degree", "90-Degree", "Rounded"),
    "topology": ("Shortest", "Horizontal", "Vertical", "DaisyChainSimple", "DaisyChainMidDriven", "Starburst"),
    "padConnectStyle": ("Relief", "Direct"),
    "reliefEntries": ("4", "2"),
    "reliefAngle": ("90 Angle", "45 Angle"),
}


def mm_to_mil(mm: float) -> float:
    return mm / 0.0254


def fmt_mil(mm: float) -> str:
    val = round(mm_to_mil(mm), 4)
    if abs(val) < 1e-9:
        return "0mil"
    text = f"{val:.4f}".rstrip("0").rstrip(".")
    return f"{text}mil"


def mm_to_altium_coord(mm: float) -> int:
    # Altium internal coordinate unit: 1 mil = 10,000 units.
    return int(round(mm_to_mil(mm) * 10000.0))


def _unique_id(seed: str) -> str:
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    return "".join(chr(ord("A") + (b % 26)) for b in digest[:8])


def normalize_options(options: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = options if isinstance(options, dict) else {}
    try:
        layers = int(raw.get("layers", 4))
    except (TypeError, ValueError):
        layers = 4
    if layers not in (1, 2, 4, 6):
        layers = 4

    outer_copper = str(raw.get("outerCopper", "1")).strip()
    valid_outer = {opt["value"] for opt in OUTER_COPPER_OPTIONS if layers in opt["layers"]}
    if outer_copper not in valid_outer:
        outer_copper = "1"

    inner_copper = str(raw.get("innerCopper", "0.5")).strip()
    if layers < 4:
        inner_copper = outer_copper
    elif inner_copper not in ("0.5", "1", "2"):
        inner_copper = "0.5"

    precision = str(raw.get("precision", "recommended")).strip().lower()
    if precision not in ("recommended", "standard", "precision"):
        precision = "recommended"
    if layers == 1 and precision == "precision":
        precision = "standard"

    mask_color = str(raw.get("maskColor", "green")).strip().lower()
    if mask_color not in ("green", "black_white"):
        mask_color = "green"

    try:
        mask_expansion_mm = float(raw.get("maskExpansion", 0.05))
    except (TypeError, ValueError):
        mask_expansion_mm = 0.05
    if mask_expansion_mm < 0.0 or mask_expansion_mm > 0.25:
        mask_expansion_mm = 0.05

    edge_type = str(raw.get("edgeType", "routed")).strip().lower()
    if edge_type not in ("routed", "vcut"):
        edge_type = "routed"

    return {
        "layers": layers,
        "outerCopper": outer_copper,
        "innerCopper": inner_copper,
        "precision": precision,
        "maskColor": mask_color,
        "maskExpansion": "0" if abs(mask_expansion_mm) < 1e-9 else f"{mask_expansion_mm:.2f}",
        "maskExpansionMm": mask_expansion_mm,
        "edgeType": edge_type,
    }


def jlcpcb_hard_limits(options: dict[str, Any] | None = None) -> dict[str, float]:
    """Official JLCPCB hard minimum capabilities (mm) for DFM warning checks."""
    cfg = normalize_options(options)
    layers = cfg["layers"]
    is_multi = layers >= 4
    outer_oz = cfg["outerCopper"]
    inner_oz = cfg["innerCopper"]
    mask_color = cfg["maskColor"]
    edge_type = cfg["edgeType"]

    outer_min = _TRACE_SPACE_MM[(is_multi, outer_oz)]
    inner_min = _TRACE_SPACE_MM[(True, inner_oz)] if is_multi else outer_min
    min_via_hole = 0.30 if layers == 1 else 0.15
    min_via_dia = 0.50 if layers == 1 else 0.25
    pth_annular = 0.254 if outer_oz != "1" else (0.15 if is_multi else 0.18)
    mask_sliver = 0.20 if outer_oz != "1" else (0.13 if mask_color == "black_white" else 0.10)
    board_edge = 0.40 if edge_type == "vcut" else 0.20

    return {
        "outerClearanceMm": outer_min,
        "innerClearanceMm": inner_min,
        "smdPadClearanceMm": outer_min,
        "thPadClearanceMm": outer_min,
        "viaClearanceMm": outer_min,
        "copperClearanceMm": outer_min,
        "holeClearanceMm": 0.20,
        "outerMinWidthMm": outer_min,
        "outerPrefWidthMm": outer_min,
        "innerMinWidthMm": inner_min,
        "innerPrefWidthMm": inner_min,
        "diffMinGapMm": outer_min,
        "minViaHoleMm": min_via_hole,
        "minViaDiaMm": min_via_dia,
        "prefViaHoleMm": min_via_hole,
        "prefViaDiaMm": min_via_dia,
        "minHoleMm": min_via_hole,
        "viaAnnularRingMm": 0.05 if layers >= 2 else 0.10,
        "pthAnnularRingMm": pth_annular,
        "viaHoleToHoleMm": 0.20,
        "padHoleToHoleMm": 0.45,
        "planeClearanceViaMm": 0.20,
        "planeClearancePthMm": 0.30,
        "reliefWidthMm": outer_min,
        "reliefAirgapMm": outer_min,
        "maskSliverMm": mask_sliver,
        "silkToMaskMm": 0.15,
        "boardOutlineMm": board_edge,
    }


def default_values(options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Compute default editable rule values from JLCPCB preset options."""
    cfg = normalize_options(options)
    layers = cfg["layers"]
    is_multi = layers >= 4
    outer_oz = cfg["outerCopper"]
    inner_oz = cfg["innerCopper"]
    precision = cfg["precision"]
    mask_color = cfg["maskColor"]
    mask_expansion_mm = cfg["maskExpansionMm"]
    edge_type = cfg["edgeType"]

    base_outer = _TRACE_SPACE_MM[(is_multi, outer_oz)]
    base_inner = _TRACE_SPACE_MM[(True, inner_oz)] if is_multi else base_outer

    if precision == "recommended":
        if layers == 1:
            outer_min = 0.15
        elif not is_multi and outer_oz == "1":
            outer_min = 0.127
        elif is_multi and outer_oz == "1":
            outer_min = 0.10
        elif outer_oz == "2":
            outer_min = 0.18 if not is_multi else 0.16
        else:
            outer_min = round(base_outer + 0.02, 3)

        inner_min = (0.10 if inner_oz in ("0.5", "1") else 0.16) if is_multi else outer_min
    else:
        outer_min = base_outer
        inner_min = base_inner

    outer_pref = max(0.20 if not is_multi else 0.15, round(outer_min + 0.05, 3))
    inner_pref = max(0.15, round(inner_min + 0.05, 3))

    if layers == 1:
        min_hole, min_via_hole, min_via_dia = 0.30, 0.30, 0.50
        pref_via_hole, pref_via_dia, via_annular = 0.40, 0.80, 0.10
    elif precision == "precision":
        min_hole, min_via_hole, min_via_dia = 0.15, 0.15, 0.25
        pref_via_hole, pref_via_dia, via_annular = 0.20, (0.35 if is_multi else 0.40), 0.05
    elif precision == "standard":
        min_hole = 0.20 if is_multi else 0.25
        min_via_hole = 0.20 if is_multi else 0.30
        min_via_dia = 0.45
        pref_via_hole = 0.30
        pref_via_dia = 0.50 if is_multi else 0.60
        via_annular = 0.075
    else:  # recommended
        min_hole = 0.20 if is_multi else 0.30
        min_via_hole = 0.20 if is_multi else 0.30
        min_via_dia = 0.45 if outer_oz == "1" else 0.50
        pref_via_hole = 0.30
        pref_via_dia = 0.50 if is_multi else 0.60
        via_annular = 0.075 if outer_oz == "1" else 0.10

    if outer_oz != "1":
        pth_annular = 0.254
    elif is_multi:
        pth_annular = 0.20 if precision == "recommended" else 0.15
    else:
        pth_annular = 0.25 if precision == "recommended" else 0.18

    hole_clr = 0.25 if precision == "recommended" else 0.20
    via_clr = max(outer_min, 0.127 if precision == "recommended" else outer_min)
    th_clr = max(outer_min, 0.20 if precision == "recommended" else (0.15 if precision == "standard" else outer_min))
    smd_clr = max(outer_min, 0.15 if precision == "recommended" else (0.127 if precision == "standard" else outer_min))
    copper_clr = max(outer_min, 0.15 if precision == "recommended" else outer_min)

    mask_sliver = 0.20 if outer_oz != "1" else (0.13 if mask_color == "black_white" else 0.10)
    via_h2h = 0.25 if precision == "recommended" else 0.20
    board_outline = 0.40 if edge_type == "vcut" else 0.20
    relief_w = max(outer_min, 0.20 if precision == "recommended" else 0.15)
    relief_gap = max(outer_min, 0.20 if precision == "recommended" else 0.15)

    return {
        # Electrical Clearance
        "outerClearanceMm": outer_min,
        "innerClearanceMm": inner_min,
        "smdPadClearanceMm": smd_clr,
        "thPadClearanceMm": th_clr,
        "viaClearanceMm": via_clr,
        "copperClearanceMm": copper_clr,
        "holeClearanceMm": hole_clr,
        "ignorePadToPadInFootprint": False,
        "allowShortCircuit": False,
        # Routing Width & Power
        "outerMinWidthMm": outer_min,
        "outerPrefWidthMm": outer_pref,
        "outerMaxWidthMm": 25.4,
        "innerMinWidthMm": inner_min,
        "innerPrefWidthMm": inner_pref,
        "includePowerWidthRule": True,
        "powerMinWidthMm": max(0.30, round(outer_pref * 1.5, 2)),
        "powerPrefWidthMm": max(0.50, round(outer_pref * 2.5, 2)),
        "powerMaxWidthMm": 25.4,
        # Routing Style & Diff Pairs
        "cornerStyle": "45-Degree",
        "topology": "Shortest",
        "diffMinGapMm": outer_min,
        "diffPrefGapMm": max(outer_min, 0.15 if precision == "recommended" else outer_min),
        "diffMaxGapMm": 0.635,
        "includeFanoutRules": True,
        # Vias & Drilling
        "minViaHoleMm": min_via_hole,
        "minViaDiaMm": min_via_dia,
        "prefViaHoleMm": pref_via_hole,
        "prefViaDiaMm": pref_via_dia,
        "minHoleMm": min_hole,
        "maxHoleMm": 6.30,
        "viaAnnularRingMm": via_annular,
        "pthAnnularRingMm": pth_annular,
        "viaHoleToHoleMm": via_h2h,
        "padHoleToHoleMm": 0.45,
        # Plane & Polygon
        "planeClearanceViaMm": 0.20,
        "planeClearancePthMm": 0.30,
        "padConnectStyle": "Relief",
        "directConnectVias": True,
        "includePowerPadDirect": True,
        "reliefWidthMm": relief_w,
        "reliefAirgapMm": relief_gap,
        "reliefEntries": "4",
        "reliefAngle": "90 Angle",
        # Mask & Silkscreen
        "maskExpansionMm": mask_expansion_mm,
        "pasteExpansionMm": 0.0,
        "maskSliverMm": mask_sliver,
        "silkToMaskMm": 0.15,
        "silkToSilkMm": 0.15,
        # Board, Placement & Testpoint
        "boardOutlineMm": board_outline,
        "componentClearanceMm": 0.20,
        "maxHeightMm": 25.4,
        "includeTestpointRules": True,
        "testpointMinSizeMm": 1.0,
        "testpointPrefSizeMm": 1.2,
    }


def resolve_values(options: dict[str, Any] | None = None, overrides: dict[str, Any] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (normalized_options, merged_values) with validated overrides."""
    cfg = normalize_options(options)
    vals = default_values(cfg)
    if isinstance(overrides, dict):
        for key, raw in overrides.items():
            if key in _NUMERIC_BOUNDS:
                try:
                    num = float(raw)
                except (TypeError, ValueError):
                    continue
                lo, hi = _NUMERIC_BOUNDS[key]
                vals[key] = round(max(lo, min(hi, num)), 4)
            elif key in _BOOL_KEYS:
                vals[key] = bool(raw)
            elif key in _ENUM_OPTIONS and str(raw) in _ENUM_OPTIONS[key]:
                vals[key] = str(raw)
    # Keep relational consistency sane without overriding user intent unnecessarily
    if vals["outerPrefWidthMm"] < vals["outerMinWidthMm"]:
        vals["outerPrefWidthMm"] = vals["outerMinWidthMm"]
    if vals["innerPrefWidthMm"] < vals["innerMinWidthMm"]:
        vals["innerPrefWidthMm"] = vals["innerMinWidthMm"]
    if vals["outerMaxWidthMm"] < vals["outerPrefWidthMm"]:
        vals["outerMaxWidthMm"] = vals["outerPrefWidthMm"]
    if vals["powerPrefWidthMm"] < vals["powerMinWidthMm"]:
        vals["powerPrefWidthMm"] = vals["powerMinWidthMm"]
    if vals["prefViaHoleMm"] < vals["minViaHoleMm"]:
        vals["prefViaHoleMm"] = vals["minViaHoleMm"]
    if vals["prefViaDiaMm"] < vals["minViaDiaMm"]:
        vals["prefViaDiaMm"] = vals["minViaDiaMm"]
    if vals["diffPrefGapMm"] < vals["diffMinGapMm"]:
        vals["diffPrefGapMm"] = vals["diffMinGapMm"]
    if vals["diffMaxGapMm"] < vals["diffPrefGapMm"]:
        vals["diffMaxGapMm"] = vals["diffPrefGapMm"]
    return cfg, vals


def check_warnings(options: dict[str, Any] | None = None, overrides: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Return DFM warnings for any value below JLCPCB's hard manufacturing limit."""
    cfg, vals = resolve_values(options, overrides)
    limits = jlcpcb_hard_limits(cfg)
    warnings: list[dict[str, Any]] = []
    for key, hard_min in limits.items():
        if key in ("innerClearanceMm", "innerMinWidthMm", "innerPrefWidthMm") and cfg["layers"] < 4:
            continue
        actual = vals.get(key)
        if isinstance(actual, (int, float)) and actual + 1e-6 < hard_min:
            warnings.append({
                "key": key,
                "actual": actual,
                "min": hard_min,
                "message": f"{key}: {actual:.3g} mm is below JLCPCB minimum ({hard_min:.3g} mm)",
            })
    if vals["minViaDiaMm"] - vals["minViaHoleMm"] + 1e-6 < 0.10:
        warnings.append({
            "key": "minViaDiaMm",
            "actual": vals["minViaDiaMm"],
            "min": round(vals["minViaHoleMm"] + 0.10, 3),
            "message": "Via diameter must be at least 0.10 mm larger than via hole.",
        })
    return warnings


def suggested_filename(options: dict[str, Any] | None = None, has_custom: bool = False) -> str:
    cfg = normalize_options(options)
    layers_tag = f"{cfg['layers']}L" if cfg["layers"] < 6 else "6LPlus"
    outer_tag = f"{cfg['outerCopper'].replace('.', 'p')}oz"
    prec_tag = {
        "recommended": "Recommended",
        "standard": "StandardMin",
        "precision": "FinePitch",
    }[cfg["precision"]]
    suffix = ""
    if cfg["layers"] >= 4 and cfg["innerCopper"] != "0.5":
        suffix += f"_Inner{cfg['innerCopper'].replace('.', 'p')}oz"
    if cfg["edgeType"] == "vcut":
        suffix += "_VCut"
    if cfg["maskColor"] == "black_white":
        suffix += "_BlackWhiteMask"
    if has_custom:
        suffix += "_Custom"
    return f"JLCPCB_{layers_tag}_{outer_tag}_{prec_tag}{suffix}.RUL"


def _rule_record(
    *,
    kind: str,
    name: str,
    priority: int = 1,
    netscope: str = "AnyNet",
    scope1: str = "All",
    scope2: str = "All",
    comment: str = " ",
    fields: list[tuple[str, str]] | None = None,
) -> str:
    safe_comment = comment.replace("|", "/").replace("\r", " ").replace("\n", " ") or " "
    parts = [
        ("SELECTION", "FALSE"),
        ("LAYER", "TOP"),
        ("LOCKED", "FALSE"),
        ("POLYGONOUTLINE", "FALSE"),
        ("USERROUTED", "TRUE"),
        ("KEEPOUT", "FALSE"),
        ("UNIONINDEX", "0"),
        ("RULEKIND", kind),
        ("NETSCOPE", netscope),
        ("LAYERKIND", "SameLayer"),
        ("SCOPE1EXPRESSION", scope1),
        ("SCOPE2EXPRESSION", scope2),
        ("NAME", name),
        ("ENABLED", "TRUE"),
        ("PRIORITY", str(priority)),
        ("COMMENT", safe_comment),
        ("UNIQUEID", _unique_id(f"{kind}:{name}:{scope1}:{scope2}")),
        ("DEFINEDBYLOGICALDOCUMENT", "FALSE"),
    ]
    if fields:
        parts.extend(fields)
    return "|".join(f"{k}={v}" for k, v in parts) + "\u00b6"


def _build_clearance_matrix(
    *,
    base_mm: float,
    hole_mm: float,
    smd_pad_mm: float | None = None,
    th_pad_mm: float | None = None,
    via_mm: float | None = None,
    copper_mm: float | None = None,
) -> str:
    """Build Altium OBJECTCLEARANCES matrix covering all 10 object types cleanly."""
    pairs: dict[tuple[str, str], float] = {}

    def put(a: str, b: str, mm: float) -> None:
        if mm <= base_mm + 1e-6:
            return
        key = (a, b)
        prev = pairs.get(key)
        if prev is None or mm > prev:
            pairs[key] = mm

    # Hole-to-all (drill hole edge to every copper object)
    for obj in CLEARANCE_OBJECTS:
        put(obj, "ClearanceObj_Hole", hole_mm)

    # SMD Pad-to-SMD Pad
    if smd_pad_mm is not None:
        put("ClearanceObj_SMDPad", "ClearanceObj_SMDPad", smd_pad_mm)

    # TH Pad to copper objects
    if th_pad_mm is not None:
        for obj in ("ClearanceObj_Arc", "ClearanceObj_Track", "ClearanceObj_SMDPad", "ClearanceObj_THPad",
                    "ClearanceObj_Fill", "ClearanceObj_Poly", "ClearanceObj_Region", "ClearanceObj_Text"):
            put(obj, "ClearanceObj_THPad", th_pad_mm)

    # Via to copper objects
    if via_mm is not None:
        for obj in ("ClearanceObj_Arc", "ClearanceObj_Track", "ClearanceObj_SMDPad", "ClearanceObj_THPad",
                    "ClearanceObj_Via", "ClearanceObj_Fill", "ClearanceObj_Poly", "ClearanceObj_Region", "ClearanceObj_Text"):
            put(obj, "ClearanceObj_Via", via_mm)

    # Copper (Polygon / Fill / Region) to Track / Pads / Text / Copper
    if copper_mm is not None:
        copper_objs = ("ClearanceObj_Fill", "ClearanceObj_Poly", "ClearanceObj_Region")
        for cobj in copper_objs:
            for other in CLEARANCE_OBJECTS:
                put(other, cobj, copper_mm)

    return ";".join(f"{a}-{b}:{mm_to_altium_coord(val)}" for (a, b), val in pairs.items())


def generate_rul_text(options: dict[str, Any] | None = None, overrides: dict[str, Any] | None = None) -> str:
    """Return the complete Altium Designer .RUL payload (decoded string, CRLF + pilcrow)."""
    cfg, v = resolve_values(options, overrides)
    layers = cfg["layers"]
    tag = f"JLCPCB {layers}L{'+' if layers >= 6 else ''} {cfg['outerCopper']}oz ({cfg['precision']})"
    lines: list[str] = []

    # ── 1. ELECTRICAL ──────────────────────────────────────────────────────────
    ignore_fp = "TRUE" if v["ignorePadToPadInFootprint"] else "FALSE"
    split_layers = layers >= 4 and abs(v["outerClearanceMm"] - v["innerClearanceMm"]) > 1e-6
    if split_layers:
        outer_matrix = _build_clearance_matrix(
            base_mm=v["outerClearanceMm"],
            hole_mm=v["holeClearanceMm"],
            smd_pad_mm=v["smdPadClearanceMm"],
            th_pad_mm=v["thPadClearanceMm"],
            via_mm=v["viaClearanceMm"],
            copper_mm=v["copperClearanceMm"],
        )
        lines.append(_rule_record(
            kind="Clearance",
            name="JLCPCB_Clearance_Outer",
            priority=1,
            netscope="DifferentNets",
            scope1="OnTopLayer Or OnBottomLayer Or IsVia Or IsThruPin",
            scope2="OnTopLayer Or OnBottomLayer Or IsVia Or IsThruPin",
            comment=f"{tag} outer layer copper clearance ({v['outerClearanceMm']:.3g}mm)",
            fields=[
                ("GAP", fmt_mil(v["outerClearanceMm"])),
                ("GENERICCLEARANCE", fmt_mil(v["outerClearanceMm"])),
                ("IGNOREPADTOPADCLEARANCEINFOOTPRINT", ignore_fp),
                ("OBJECTCLEARANCES", outer_matrix or " "),
            ],
        ))
        inner_matrix = _build_clearance_matrix(
            base_mm=v["innerClearanceMm"],
            hole_mm=v["holeClearanceMm"],
            th_pad_mm=v["thPadClearanceMm"],
            via_mm=v["viaClearanceMm"],
            copper_mm=v["copperClearanceMm"],
        )
        lines.append(_rule_record(
            kind="Clearance",
            name="JLCPCB_Clearance_Inner",
            priority=2,
            netscope="DifferentNets",
            scope1="All",
            scope2="All",
            comment=f"{tag} inner layer copper clearance ({v['innerClearanceMm']:.3g}mm)",
            fields=[
                ("GAP", fmt_mil(v["innerClearanceMm"])),
                ("GENERICCLEARANCE", fmt_mil(v["innerClearanceMm"])),
                ("IGNOREPADTOPADCLEARANCEINFOOTPRINT", ignore_fp),
                ("OBJECTCLEARANCES", inner_matrix or " "),
            ],
        ))
    else:
        matrix = _build_clearance_matrix(
            base_mm=v["outerClearanceMm"],
            hole_mm=v["holeClearanceMm"],
            smd_pad_mm=v["smdPadClearanceMm"],
            th_pad_mm=v["thPadClearanceMm"],
            via_mm=v["viaClearanceMm"],
            copper_mm=v["copperClearanceMm"],
        )
        lines.append(_rule_record(
            kind="Clearance",
            name="JLCPCB_Clearance",
            priority=1,
            netscope="DifferentNets",
            comment=f"{tag} copper clearance ({v['outerClearanceMm']:.3g}mm)",
            fields=[
                ("GAP", fmt_mil(v["outerClearanceMm"])),
                ("GENERICCLEARANCE", fmt_mil(v["outerClearanceMm"])),
                ("IGNOREPADTOPADCLEARANCEINFOOTPRINT", ignore_fp),
                ("OBJECTCLEARANCES", matrix or " "),
            ],
        ))

    lines.append(_rule_record(
        kind="ShortCircuit",
        name="JLCPCB_ShortCircuit",
        comment=f"{tag} short-circuit check",
        fields=[("ALLOWED", "TRUE" if v["allowShortCircuit"] else "FALSE")],
    ))
    lines.append(_rule_record(
        kind="UnRoutedNet",
        name="JLCPCB_UnRoutedNet",
        comment=f"{tag} check unrouted nets",
    ))
    lines.append(_rule_record(
        kind="UnpouredPolygon",
        name="JLCPCB_UnpouredPolygon",
        comment=f"{tag} check modified/unpoured polygons",
    ))

    # ── 2. ROUTING ─────────────────────────────────────────────────────────────
    width_priority = 1
    if v["includePowerWidthRule"]:
        lines.append(_rule_record(
            kind="Width",
            name="JLCPCB_Width_Power",
            priority=width_priority,
            scope1="InNetClass('Power')",
            comment=f"{tag} Power net class width ({v['powerMinWidthMm']:.3g}-{v['powerPrefWidthMm']:.3g}mm)",
            fields=[
                ("MAXLIMIT", fmt_mil(v["powerMaxWidthMm"])),
                ("MINLIMIT", fmt_mil(v["powerMinWidthMm"])),
                ("PREFEREDWIDTH", fmt_mil(v["powerPrefWidthMm"])),
                ("MINIMP", "50.000000"),
                ("MAXIMP", "50.000000"),
                ("FAVIMP", "50.000000"),
            ],
        ))
        width_priority += 1

    width_fields = [
        ("MAXLIMIT", fmt_mil(v["outerMaxWidthMm"])),
        ("MINLIMIT", fmt_mil(min(v["outerMinWidthMm"], v["innerMinWidthMm"]))),
        ("PREFEREDWIDTH", fmt_mil(v["outerPrefWidthMm"])),
        ("TOPLAYER_MINWIDTH", fmt_mil(v["outerMinWidthMm"])),
        ("TOPLAYER_PREFWIDTH", fmt_mil(v["outerPrefWidthMm"])),
        ("TOPLAYER_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])),
    ]
    for idx in range(1, 31):
        width_fields.append((f"MIDLAYER{idx}_MINWIDTH", fmt_mil(v["innerMinWidthMm"])))
        width_fields.append((f"MIDLAYER{idx}_PREFWIDTH", fmt_mil(v["innerPrefWidthMm"])))
        width_fields.append((f"MIDLAYER{idx}_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])))
    width_fields.extend([
        ("BOTTOMLAYER_MINWIDTH", fmt_mil(v["outerMinWidthMm"])),
        ("BOTTOMLAYER_PREFWIDTH", fmt_mil(v["outerPrefWidthMm"])),
        ("BOTTOMLAYER_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])),
        ("MINIMP", "50.000000"),
        ("MAXIMP", "50.000000"),
        ("FAVIMP", "50.000000"),
    ])
    lines.append(_rule_record(
        kind="Width",
        name="JLCPCB_Width",
        priority=width_priority,
        comment=f"{tag} track width (outer {v['outerMinWidthMm']:.3g}mm, inner {v['innerMinWidthMm']:.3g}mm)",
        fields=width_fields,
    ))

    lines.append(_rule_record(
        kind="RoutingTopology",
        name="JLCPCB_RoutingTopology",
        comment=f"{tag} routing topology",
        fields=[("TOPOLOGY", v["topology"])],
    ))
    lines.append(_rule_record(
        kind="RoutingPriority",
        name="JLCPCB_RoutingPriority",
        comment=f"{tag} routing priority",
        fields=[("ROUTINGPRIORITY", "0")],
    ))

    layer_fields = [("TOP LAYER_V5", "TRUE")]
    for idx in range(1, 31):
        enabled_mid = "TRUE" if layers >= 4 else "FALSE"
        layer_fields.append((f"MID LAYER {idx}_V5", enabled_mid))
    layer_fields.append(("BOTTOM LAYER_V5", "FALSE" if layers == 1 else "TRUE"))
    lines.append(_rule_record(
        kind="RoutingLayers",
        name="JLCPCB_RoutingLayers",
        comment=f"{tag} active routing layers",
        fields=layer_fields,
    ))

    lines.append(_rule_record(
        kind="RoutingCorners",
        name="JLCPCB_RoutingCorners",
        comment=f"{tag} routing corner style",
        fields=[
            ("CORNERSTYLE", v["cornerStyle"]),
            ("MINSETBACK", "100mil"),
            ("MAXSETBACK", "100mil"),
        ],
    ))

    lines.append(_rule_record(
        kind="RoutingVias",
        name="JLCPCB_RoutingVias",
        comment=f"{tag} via min {v['minViaHoleMm']:.2f}/{v['minViaDiaMm']:.2f}mm, pref {v['prefViaHoleMm']:.2f}/{v['prefViaDiaMm']:.2f}mm",
        fields=[
            ("HOLEWIDTH", fmt_mil(v["prefViaHoleMm"])),
            ("WIDTH", fmt_mil(v["prefViaDiaMm"])),
            ("VIASTYLE", "Through Hole"),
            ("MINHOLEWIDTH", fmt_mil(v["minViaHoleMm"])),
            ("MINWIDTH", fmt_mil(v["minViaDiaMm"])),
            ("MAXHOLEWIDTH", fmt_mil(v["maxHoleMm"])),
            ("MAXWIDTH", fmt_mil(v["maxHoleMm"] + 0.30)),
        ],
    ))

    if v["includeFanoutRules"]:
        fanout_specs = (
            (1, "Fanout_BGA", "IsBGA", "Alternating"),
            (2, "Fanout_LCC", "IsLCC", "Alternating"),
            (3, "Fanout_SOIC", "IsSOIC", "Alternating"),
            (4, "Fanout_Small", "(CompPinCount < 5)", "OutThenIn"),
            (5, "Fanout_Default", "All", "Alternating"),
        )
        for prio, fname, scope, direction in fanout_specs:
            lines.append(_rule_record(
                kind="FanoutControl",
                name=f"JLCPCB_{fname}",
                priority=prio,
                scope1=scope,
                comment=f"{tag} {fname}",
                fields=[
                    ("BGADIR", "Out"),
                    ("BGAVIAMODE", "Centered"),
                    ("FANOUTSTYLE", "Auto"),
                    ("FANOUTDIRECTION", direction),
                    ("VIAGRID", "1mil"),
                ],
            ))

    diff_fields = [
        ("MAXLIMIT", fmt_mil(v["diffMaxGapMm"])),
        ("MINLIMIT", fmt_mil(v["diffMinGapMm"])),
        ("MOSTFREQGAP", fmt_mil(v["diffPrefGapMm"])),
        ("TOPLAYER_MINGAP", fmt_mil(v["diffMinGapMm"])),
        ("TOPLAYER_PREFGAP", fmt_mil(v["diffPrefGapMm"])),
        ("TOPLAYER_MAXGAP", fmt_mil(v["diffMaxGapMm"])),
        ("TOPLAYER_MINWIDTH", fmt_mil(v["outerMinWidthMm"])),
        ("TOPLAYER_PREFWIDTH", fmt_mil(v["outerPrefWidthMm"])),
        ("TOPLAYER_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])),
    ]
    inner_diff_min = min(v["diffMinGapMm"], v["innerClearanceMm"]) if layers >= 4 else v["diffMinGapMm"]
    for idx in range(1, 31):
        diff_fields.append((f"MIDLAYER{idx}_MINGAP", fmt_mil(inner_diff_min)))
        diff_fields.append((f"MIDLAYER{idx}_PREFGAP", fmt_mil(max(inner_diff_min, v["diffPrefGapMm"]))))
        diff_fields.append((f"MIDLAYER{idx}_MAXGAP", fmt_mil(v["diffMaxGapMm"])))
        diff_fields.append((f"MIDLAYER{idx}_MINWIDTH", fmt_mil(v["innerMinWidthMm"])))
        diff_fields.append((f"MIDLAYER{idx}_PREFWIDTH", fmt_mil(v["innerPrefWidthMm"])))
        diff_fields.append((f"MIDLAYER{idx}_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])))
    diff_fields.extend([
        ("BOTTOMLAYER_MINGAP", fmt_mil(v["diffMinGapMm"])),
        ("BOTTOMLAYER_PREFGAP", fmt_mil(v["diffPrefGapMm"])),
        ("BOTTOMLAYER_MAXGAP", fmt_mil(v["diffMaxGapMm"])),
        ("BOTTOMLAYER_MINWIDTH", fmt_mil(v["outerMinWidthMm"])),
        ("BOTTOMLAYER_PREFWIDTH", fmt_mil(v["outerPrefWidthMm"])),
        ("BOTTOMLAYER_MAXWIDTH", fmt_mil(v["outerMaxWidthMm"])),
        ("MAXUNCOUPLEDLENGTH", "500mil"),
    ])
    lines.append(_rule_record(
        kind="DiffPairsRouting",
        name="JLCPCB_DiffPairs",
        comment=f"{tag} differential pair routing constraints",
        fields=diff_fields,
    ))

    # ── 3. MASK ────────────────────────────────────────────────────────────────
    lines.append(_rule_record(
        kind="SolderMaskExpansion",
        name="JLCPCB_SolderMaskExpansion",
        comment=f"{tag} soldermask expansion ({v['maskExpansionMm']:.2f}mm)",
        fields=[("EXPANSION", fmt_mil(v["maskExpansionMm"]))],
    ))
    lines.append(_rule_record(
        kind="PasteMaskExpansion",
        name="JLCPCB_PasteMaskExpansion",
        comment=f"{tag} paste mask expansion ({v['pasteExpansionMm']:.2f}mm)",
        fields=[("EXPANSION", fmt_mil(v["pasteExpansionMm"]))],
    ))

    # ── 4. PLANE & POLYGON ─────────────────────────────────────────────────────
    via_connect = "Direct" if v["directConnectVias"] else v["padConnectStyle"]
    plane_conn_prio = 1
    if v["includePowerPadDirect"]:
        lines.append(_rule_record(
            kind="PlaneConnect",
            name="JLCPCB_PlaneConnectPowerPads",
            priority=plane_conn_prio,
            scope1="InPadClass('PowerPads')",
            comment=f"{tag} direct plane connection for PowerPads",
            fields=[
                ("PLANECONNECTSTYLE", "Direct"),
                ("RELIEFEXPANSION", fmt_mil(v["planeClearancePthMm"])),
                ("RELIEFENTRIES", v["reliefEntries"]),
                ("RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
                ("RELIEFAIRGAP", fmt_mil(v["reliefAirgapMm"])),
            ],
        ))
        plane_conn_prio += 1

    lines.append(_rule_record(
        kind="PlaneConnect",
        name="JLCPCB_PlaneConnect",
        priority=plane_conn_prio,
        comment=f"{tag} plane connect style",
        fields=[
            ("PAD.PLANECONNECTSTYLE", v["padConnectStyle"]),
            ("PAD.RELIEFEXPANSION", fmt_mil(v["planeClearancePthMm"])),
            ("PAD.RELIEFENTRIES", v["reliefEntries"]),
            ("PAD.RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
            ("PAD.RELIEFAIRGAP", fmt_mil(v["reliefAirgapMm"])),
            ("VIA.PLANECONNECTSTYLE", via_connect),
            ("VIA.RELIEFEXPANSION", fmt_mil(v["planeClearanceViaMm"])),
            ("VIA.RELIEFENTRIES", v["reliefEntries"]),
            ("VIA.RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
            ("VIA.RELIEFAIRGAP", fmt_mil(v["reliefAirgapMm"])),
        ],
    ))

    lines.append(_rule_record(
        kind="PlaneClearance",
        name="JLCPCB_PlaneClearance_PTH",
        priority=1,
        scope1="IsPad",
        comment=f"{tag} inner plane clearance to PTH pads ({v['planeClearancePthMm']:.2f}mm)",
        fields=[("CLEARANCE", fmt_mil(v["planeClearancePthMm"]))],
    ))
    lines.append(_rule_record(
        kind="PlaneClearance",
        name="JLCPCB_PlaneClearance",
        priority=2,
        comment=f"{tag} inner plane clearance to vias ({v['planeClearanceViaMm']:.2f}mm)",
        fields=[("CLEARANCE", fmt_mil(v["planeClearanceViaMm"]))],
    ))

    poly_conn_prio = 1
    if v["includePowerPadDirect"]:
        lines.append(_rule_record(
            kind="PolygonConnect",
            name="JLCPCB_PolygonConnectPowerPads",
            priority=poly_conn_prio,
            scope2="(InPadClass('PowerPads'))",
            comment=f"{tag} direct polygon connection for PowerPads",
            fields=[
                ("CONNECTSTYLE", "Direct"),
                ("RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
                ("RELIEFENTRIES", v["reliefEntries"]),
                ("POLYGONRELIEFANGLE", v["reliefAngle"]),
                ("AIRGAPWIDTH", fmt_mil(v["reliefAirgapMm"])),
            ],
        ))
        poly_conn_prio += 1

    lines.append(_rule_record(
        kind="PolygonConnect",
        name="JLCPCB_PolygonConnect",
        priority=poly_conn_prio,
        comment=f"{tag} polygon connect style",
        fields=[
            ("THPAD.CONNECTSTYLE", v["padConnectStyle"]),
            ("THPAD.RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
            ("THPAD.RELIEFENTRIES", v["reliefEntries"]),
            ("THPAD.POLYGONRELIEFANGLE", v["reliefAngle"]),
            ("THPAD.AIRGAPWIDTH", fmt_mil(v["reliefAirgapMm"])),
            ("SMDPAD.CONNECTSTYLE", v["padConnectStyle"]),
            ("SMDPAD.RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
            ("SMDPAD.RELIEFENTRIES", v["reliefEntries"]),
            ("SMDPAD.POLYGONRELIEFANGLE", v["reliefAngle"]),
            ("SMDPAD.AIRGAPWIDTH", fmt_mil(v["reliefAirgapMm"])),
            ("VIA.CONNECTSTYLE", via_connect),
            ("VIA.RELIEFCONDUCTORWIDTH", fmt_mil(v["reliefWidthMm"])),
            ("VIA.RELIEFENTRIES", v["reliefEntries"]),
            ("VIA.POLYGONRELIEFANGLE", v["reliefAngle"]),
            ("VIA.AIRGAPWIDTH", fmt_mil(v["reliefAirgapMm"])),
        ],
    ))

    # ── 5. TESTPOINT ───────────────────────────────────────────────────────────
    if v["includeTestpointRules"]:
        tp_min = fmt_mil(v["testpointMinSizeMm"])
        tp_pref = fmt_mil(max(v["testpointMinSizeMm"], v["testpointPrefSizeMm"]))
        tp_max = fmt_mil(max(2.54, v["testpointPrefSizeMm"] + 1.0))
        lines.append(_rule_record(
            kind="FabricationTestpoint",
            name="JLCPCB_FabricationTestpoint",
            comment=f"{tag} fabrication testpoint style",
            fields=[
                ("SIDE", "3"),
                ("TESTPOINTUNDERCOMPONENT", "TRUE"),
                ("MINSIZE", tp_min),
                ("MAXSIZE", tp_max),
                ("PREFEREDSIZE", tp_pref),
                ("MINHOLESIZE", "0mil"),
                ("MAXHOLESIZE", "40mil"),
                ("PREFEREDHOLESIZE", "32mil"),
                ("TESTPOINTGRID", "1mil"),
                ("ALLOWSIDETOP", "TRUE"),
                ("ALLOWSIDEBOTTOM", "TRUE"),
                ("USEGRID", "TRUE"),
                ("GRIDTOLERANCE", "0.01mil"),
            ],
        ))
        lines.append(_rule_record(
            kind="FabricationTestPointUsage",
            name="JLCPCB_FabricationTestpointUsage",
            comment=f"{tag} fabrication testpoint usage",
            fields=[("VALID", "0"), ("ALLOWMULTIPLE", "FALSE")],
        ))
        lines.append(_rule_record(
            kind="AssemblyTestpoint",
            name="JLCPCB_AssemblyTestpoint",
            comment=f"{tag} assembly testpoint style",
            fields=[
                ("TESTPOINTUNDERCOMPONENT", "TRUE"),
                ("MINSIZE", tp_min),
                ("MAXSIZE", tp_max),
                ("PREFEREDSIZE", tp_pref),
                ("MINHOLESIZE", "0mil"),
                ("MAXHOLESIZE", "40mil"),
                ("PREFEREDHOLESIZE", "32mil"),
                ("TESTPOINTGRID", "1mil"),
                ("USEGRID", "TRUE"),
                ("GRIDTOLERANCE", "0.01mil"),
                ("ALLOWSIDETOP", "TRUE"),
                ("ALLOWSIDEBOTTOM", "TRUE"),
            ],
        ))
        lines.append(_rule_record(
            kind="AssemblyTestPointUsage",
            name="JLCPCB_AssemblyTestpointUsage",
            comment=f"{tag} assembly testpoint usage",
        ))

    # ── 6. MANUFACTURING ───────────────────────────────────────────────────────
    lines.append(_rule_record(
        kind="MinimumAnnularRing",
        name="JLCPCB_AnnularRing_Via",
        priority=1,
        scope1="IsVia",
        comment=f"{tag} via annular ring ({v['viaAnnularRingMm']:.3g}mm)",
        fields=[("MINIMUMRING", fmt_mil(v["viaAnnularRingMm"]))],
    ))
    lines.append(_rule_record(
        kind="MinimumAnnularRing",
        name="JLCPCB_AnnularRing_PTH",
        priority=2,
        comment=f"{tag} PTH pad annular ring ({v['pthAnnularRingMm']:.3g}mm)",
        fields=[("MINIMUMRING", fmt_mil(v["pthAnnularRingMm"]))],
    ))
    lines.append(_rule_record(
        kind="HoleSize",
        name="JLCPCB_HoleSize",
        comment=f"{tag} drill hole size {v['minHoleMm']:.2f}mm to {v['maxHoleMm']:.1f}mm",
        fields=[
            ("ABSOLUTEVALUES", "TRUE"),
            ("MINLIMIT", fmt_mil(v["minHoleMm"])),
            ("MAXLIMIT", fmt_mil(v["maxHoleMm"])),
            ("MINPERCENT", "20.000"),
            ("MAXPERCENT", "80.000"),
        ],
    ))
    lines.append(_rule_record(
        kind="LayerPairs",
        name="JLCPCB_LayerPairs",
        comment=f"{tag} enforce drill layer pairs",
        fields=[("ENFORCE", "TRUE")],
    ))
    lines.append(_rule_record(
        kind="HoleToHoleClearance",
        name="JLCPCB_HoleToHole_Via",
        priority=1,
        scope1="IsVia",
        scope2="IsVia",
        comment=f"{tag} via hole-to-hole spacing ({v['viaHoleToHoleMm']:.2f}mm)",
        fields=[
            ("GAP", fmt_mil(v["viaHoleToHoleMm"])),
            ("ALLOWSTACKEDMICROVIAS", "FALSE"),
        ],
    ))
    lines.append(_rule_record(
        kind="HoleToHoleClearance",
        name="JLCPCB_HoleToHole_Pad",
        priority=2,
        comment=f"{tag} pad hole-to-hole spacing ({v['padHoleToHoleMm']:.2f}mm)",
        fields=[
            ("GAP", fmt_mil(v["padHoleToHoleMm"])),
            ("ALLOWSTACKEDMICROVIAS", "FALSE"),
        ],
    ))
    lines.append(_rule_record(
        kind="MinimumSolderMaskSliver",
        name="JLCPCB_SolderMaskBridge",
        comment=f"{tag} minimum soldermask dam/bridge ({v['maskSliverMm']:.2f}mm)",
        fields=[("MINSOLDERMASKWIDTH", fmt_mil(v["maskSliverMm"]))],
    ))
    lines.append(_rule_record(
        kind="SilkToSolderMaskClearance",
        name="JLCPCB_SilkToMask",
        scope1="IsPad",
        comment=f"{tag} silkscreen to pad/mask clearance ({v['silkToMaskMm']:.2f}mm)",
        fields=[
            ("MINSILKSCREENTOMASKGAP", fmt_mil(v["silkToMaskMm"])),
            ("CLEARANCETOEXPOSEDCOPPER", "TRUE"),
        ],
    ))
    lines.append(_rule_record(
        kind="SilkToSilkClearance",
        name="JLCPCB_SilkToSilk",
        comment=f"{tag} silkscreen to silkscreen clearance ({v['silkToSilkMm']:.2f}mm)",
        fields=[("SILKTOSILKCLEARANCE", fmt_mil(v["silkToSilkMm"]))],
    ))
    lines.append(_rule_record(
        kind="NetAntennae",
        name="JLCPCB_NetAntennae",
        comment=f"{tag} detect stub traces",
        fields=[("NETANTENNAETOLERANCE", "0mil")],
    ))
    lines.append(_rule_record(
        kind="BoardOutlineClearance",
        name="JLCPCB_BoardOutline",
        netscope="DifferentNets",
        comment=f"{tag} copper to board edge ({cfg['edgeType']}: {v['boardOutlineMm']:.2f}mm)",
        fields=[
            ("GAP", fmt_mil(v["boardOutlineMm"])),
            ("GENERICCLEARANCE", fmt_mil(v["boardOutlineMm"])),
            ("IGNOREPADTOPADCLEARANCEINFOOTPRINT", "FALSE"),
            ("OBJECTCLEARANCES", " "),
        ],
    ))

    # ── 7. PLACEMENT ───────────────────────────────────────────────────────────
    lines.append(_rule_record(
        kind="ComponentClearance",
        name="JLCPCB_ComponentClearance",
        comment=f"{tag} component body clearance ({v['componentClearanceMm']:.2f}mm)",
        fields=[
            ("GAP", fmt_mil(v["componentClearanceMm"])),
            ("COLLISIONCHECKMODE", "3"),
            ("VERTICALGAP", fmt_mil(v["componentClearanceMm"])),
            ("SHOWDISTANCES", "TRUE"),
        ],
    ))
    lines.append(_rule_record(
        kind="Height",
        name="JLCPCB_Height",
        comment=f"{tag} maximum component height ({v['maxHeightMm']:.1f}mm)",
        fields=[
            ("MINHEIGHT", "0mil"),
            ("MAXHEIGHT", fmt_mil(v["maxHeightMm"])),
            ("PREFHEIGHT", fmt_mil(min(12.7, v["maxHeightMm"]))),
        ],
    ))

    return "\r\n".join(lines) + "\r\n"


def generate_rul_bytes(options: dict[str, Any] | None = None, overrides: dict[str, Any] | None = None) -> bytes:
    """Return Altium-native Windows-1252 encoded .RUL bytes."""
    return generate_rul_text(options, overrides).encode("cp1252")


def preview_rules(options: dict[str, Any] | None = None, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return full editable values, JLCPCB hard minimums, warnings, filename, and metadata."""
    cfg, vals = resolve_values(options, overrides)
    defaults = default_values(cfg)
    has_custom = any(vals[k] != defaults[k] for k in defaults)
    filename = suggested_filename(cfg, has_custom=has_custom)
    rule_count = len([line for line in generate_rul_text(cfg, overrides).splitlines() if line.strip()])
    limits = jlcpcb_hard_limits(cfg)
    warnings = check_warnings(cfg, overrides)

    notes: list[str] = []
    if cfg["precision"] == "precision":
        notes.append("0.15/0.25 mm vias incur an extra JLCPCB fabrication charge.")
    if cfg["layers"] >= 6:
        notes.append("6+ layer JLCPCB boards include Epoxy Filled & Capped Via-in-Pad by default.")
    if cfg["layers"] == 1:
        notes.append("1-layer boards support NPTH drills only (0.30–6.30 mm); vias are not plated.")
    if cfg["layers"] >= 4 and abs(vals["outerClearanceMm"] - vals["innerClearanceMm"]) > 1e-6:
        notes.append(f"Outer ({vals['outerClearanceMm']:.3g} mm) and Inner ({vals['innerClearanceMm']:.3g} mm) clearances are exported as separate layer-scoped rules.")

    return {
        "options": cfg,
        "values": vals,
        "defaults": defaults,
        "limits": limits,
        "warnings": warnings,
        "hasCustom": has_custom,
        "filename": filename,
        "ruleCount": rule_count,
        "notes": notes,
        "sourceUrl": CAPABILITIES_SOURCE_URL,
    }


def export_rul(
    target_path: str | Path,
    options: dict[str, Any] | None = None,
    overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Write a generated .RUL file to target_path (file or directory) and return export metadata."""
    cfg, vals = resolve_values(options, overrides)
    defaults = default_values(cfg)
    has_custom = any(vals[k] != defaults[k] for k in defaults)
    filename = suggested_filename(cfg, has_custom=has_custom)
    dest = Path(target_path).expanduser()
    if dest.exists() and dest.is_dir():
        dest = dest / filename
    elif not dest.suffix:
        dest = dest / filename
    elif dest.suffix.lower() != ".rul":
        dest = dest.with_suffix(".RUL")
    dest.parent.mkdir(parents=True, exist_ok=True)
    payload = generate_rul_bytes(cfg, overrides)
    dest.write_bytes(payload)
    rule_count = len([line for line in payload.decode("cp1252").splitlines() if line.strip()])
    return {
        "path": str(dest),
        "folder": str(dest.parent),
        "filename": dest.name,
        "bytes": len(payload),
        "ruleCount": rule_count,
    }


STANDARD_PRESETS: tuple[dict[str, Any], ...] = (
    {"layers": 2, "outerCopper": "1", "precision": "recommended"},
    {"layers": 2, "outerCopper": "1", "precision": "standard"},
    {"layers": 2, "outerCopper": "2", "precision": "recommended"},
    {"layers": 4, "outerCopper": "1", "innerCopper": "0.5", "precision": "recommended"},
    {"layers": 4, "outerCopper": "1", "innerCopper": "0.5", "precision": "standard"},
    {"layers": 4, "outerCopper": "1", "innerCopper": "0.5", "precision": "precision"},
    {"layers": 4, "outerCopper": "2", "innerCopper": "0.5", "precision": "recommended"},
    {"layers": 6, "outerCopper": "1", "innerCopper": "0.5", "precision": "recommended"},
    {"layers": 6, "outerCopper": "1", "innerCopper": "0.5", "precision": "precision"},
)


def export_preset_pack(directory: str | Path) -> list[dict[str, Any]]:
    """Generate the full pack of standard JLCPCB .RUL preset files into directory."""
    dest_dir = Path(directory).expanduser()
    dest_dir.mkdir(parents=True, exist_ok=True)
    return [export_rul(dest_dir, preset) for preset in STANDARD_PRESETS]
