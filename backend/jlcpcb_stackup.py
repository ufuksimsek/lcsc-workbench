"""Live JLCPCB stackup fetcher and Altium Designer .stackup file generator.

Queries JLCPCB's official stackup template endpoint for 4–16 layer FR-4 boards
(with verified built-in fallbacks when offline) and synthesizes 2-layer FR-4
stackups. All copper layers are named L1, L2, L3, ... top-to-bottom.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

JLCPCB_STACKUP_API = "https://cart.jlcpcb.com/shoppingCart/getImpedanceTemplateSettings"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36"

SUPPORTED_LAYERS = (2, 4, 6, 8, 10, 12, 14, 16)
THICKNESS_OPTIONS_BY_LAYER: dict[int, tuple[float, ...]] = {
    2: (0.4, 0.6, 0.8, 1.0, 1.2, 1.6, 2.0),
    4: (0.8, 1.0, 1.2, 1.6, 2.0),
    6: (1.0, 1.2, 1.6, 2.0),
    8: (1.2, 1.6, 2.0),
    10: (1.6, 2.0),
    12: (1.6, 2.0, 2.5),
    14: (1.6, 2.0, 2.5),
    16: (1.6, 2.0, 2.5),
}

# Official JLCPCB dielectric constants (Dk / Er) @ ~1 GHz
PREPREG_DK = {
    "7628": 4.4,
    "3313": 4.1,
    "2313": 4.1,
    "2116": 4.16,
    "1080": 3.91,
}
CORE_DK_2L = 4.5
CORE_DK_MULTI = 4.6
SOLDER_MASK_DK = 3.8
SOLDER_MASK_THICKNESS_MM = 0.0127  # 0.5 mil (JLCPCB >= 10 um)

COPPER_THICKNESS_MM = {
    "0.5": 0.0152,  # JLCPCB finished inner 0.5 oz
    "1": 0.035,     # 1 oz
    "2": 0.070,     # 2 oz
}

# Offline fallback templates for common JLCPCB multilayer stackups
_FALLBACK_TEMPLATES: dict[tuple[int, float, str, str], list[dict[str, Any]]] = {
    (4, 1.6, "1", "0.5"): [
        {
            "code": "JLC04161H-7628",
            "default": True,
            "fee": 0.0,
            "layers": 4,
            "boardThicknessMm": 1.6,
            "outerCopper": "1",
            "innerCopper": "0.5",
            "source": "offline",
            "stack": [
                {"kind": "copper", "thicknessMm": 0.035},
                {"kind": "prepreg", "material": "7628*1", "thicknessMm": 0.2104, "dk": 4.4},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 1.065, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "7628*1", "thicknessMm": 0.2104, "dk": 4.4},
                {"kind": "copper", "thicknessMm": 0.035},
            ],
        },
        {
            "code": "JLC04161H-3313",
            "default": False,
            "fee": 0.0,
            "layers": 4,
            "boardThicknessMm": 1.6,
            "outerCopper": "1",
            "innerCopper": "0.5",
            "source": "offline",
            "stack": [
                {"kind": "copper", "thicknessMm": 0.035},
                {"kind": "prepreg", "material": "3313*1", "thicknessMm": 0.0994, "dk": 4.1},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 1.265, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "3313*1", "thicknessMm": 0.0994, "dk": 4.1},
                {"kind": "copper", "thicknessMm": 0.035},
            ],
        },
    ],
    (6, 1.6, "1", "0.5"): [
        {
            "code": "JLC06161H-3313",
            "default": True,
            "fee": 0.0,
            "layers": 6,
            "boardThicknessMm": 1.6,
            "outerCopper": "1",
            "innerCopper": "0.5",
            "source": "offline",
            "stack": [
                {"kind": "copper", "thicknessMm": 0.035},
                {"kind": "prepreg", "material": "3313*1", "thicknessMm": 0.0994, "dk": 4.1},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 0.55, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "2116*1", "thicknessMm": 0.1164, "dk": 4.16},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 0.55, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "3313*1", "thicknessMm": 0.0994, "dk": 4.1},
                {"kind": "copper", "thicknessMm": 0.035},
            ],
        },
    ],
    (8, 1.6, "1", "0.5"): [
        {
            "code": "JLC08161H-2116",
            "default": True,
            "fee": 0.0,
            "layers": 8,
            "boardThicknessMm": 1.6,
            "outerCopper": "1",
            "innerCopper": "0.5",
            "source": "offline",
            "stack": [
                {"kind": "copper", "thicknessMm": 0.035},
                {"kind": "prepreg", "material": "2116*1", "thicknessMm": 0.1164, "dk": 4.16},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 0.30, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "2x 1080", "thicknessMm": 0.1528, "dk": 3.91},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 0.30, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "2x 1080", "thicknessMm": 0.1528, "dk": 3.91},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "core", "material": "FR-4 Core", "thicknessMm": 0.30, "dk": 4.6},
                {"kind": "copper", "thicknessMm": 0.0152},
                {"kind": "prepreg", "material": "2116*1", "thicknessMm": 0.1164, "dk": 4.16},
                {"kind": "copper", "thicknessMm": 0.035},
            ],
        },
    ],
}

_CACHE: dict[tuple[int, float, str, str], list[dict[str, Any]]] = {}
_CACHE_LOCK = threading.Lock()


def _parse_mm(raw: Any, default: float = 0.0) -> float:
    if isinstance(raw, (int, float)):
        return float(raw)
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)", str(raw or ""))
    return float(m.group(1)) if m else default


def _prepreg_dk(material: str) -> float:
    text = str(material or "")
    for key, dk in PREPREG_DK.items():
        if key in text:
            return dk
    return 4.2


def _det_guid(seed: str) -> str:
    h = hashlib.sha256(seed.encode("utf-8")).hexdigest().upper()
    return f"{{{h[0:8]}-{h[8:12]}-4{h[13:16]}-A{h[17:20]}-{h[20:32]}}}"


def _fmt_mm(val: float) -> str:
    text = f"{val:.4f}".rstrip("0").rstrip(".")
    return f"{text or '0'}mm"


def default_inner_role(layer_index: int, total_layers: int) -> str:
    """Return sensible default Altium layer role ('SIGNAL' or 'INTERNAL_PLANE') for inner layer 2..N-1."""
    if layer_index <= 1 or layer_index >= total_layers:
        return "SIGNAL"
    if total_layers == 4:
        return "INTERNAL_PLANE"  # L1 Sig, L2 Plane, L3 Plane, L4 Sig
    if total_layers == 6:
        return "INTERNAL_PLANE" if layer_index in (2, 5) else "SIGNAL"
    if total_layers == 8:
        return "INTERNAL_PLANE" if layer_index in (2, 4, 5, 7) else "SIGNAL"
    # General 10L+: planes adjacent to outer layers and alternating inner reference planes
    return "INTERNAL_PLANE" if layer_index in (2, total_layers - 1) or (layer_index % 2 == 0) else "SIGNAL"


def _merge_consecutive_dielectrics(raw_stack: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collapse adjacent prepreg / bare-core dielectric slices into a single Altium dielectric layer."""
    merged: list[dict[str, Any]] = []
    for item in raw_stack:
        if item["kind"] == "copper":
            merged.append(item)
            continue
        if merged and merged[-1]["kind"] != "copper":
            prev = merged[-1]
            t1 = prev["thicknessMm"]
            t2 = item["thicknessMm"]
            total_t = round(t1 + t2, 5)
            weighted_dk = round((prev["dk"] * t1 + item["dk"] * t2) / total_t, 3) if total_t > 0 else prev["dk"]
            mats = list(prev.get("_mats") or [prev["material"]])
            mats.append(item["material"])
            # Compact identical prepreg names: ["1080*1", "1080*1"] -> "2x 1080"
            clean = [m.split("*")[0].strip() for m in mats]
            if len(set(clean)) == 1:
                mat_label = f"{len(clean)}x {clean[0]}"
            else:
                mat_label = " + ".join(clean)
            merged[-1] = {
                "kind": "core" if ("core" in (prev["kind"], item["kind"]) and total_t >= 0.35) else "prepreg",
                "material": mat_label,
                "thicknessMm": total_t,
                "dk": weighted_dk,
                "_mats": mats,
            }
        else:
            merged.append(dict(item))
    for entry in merged:
        entry.pop("_mats", None)
    return merged


def _parse_jlcpcb_template(raw: dict[str, Any]) -> dict[str, Any] | None:
    code = str(raw.get("templateName") or "").strip()
    lam_list = raw.get("iaminationList") or []
    if not code or not lam_list:
        return None
    layers = int(raw.get("stencilLayer") or 4)
    board_t = float(raw.get("stencilPly") or 1.6)
    outer_oz = str(raw.get("cuprumThickness") or "1").rstrip("0").rstrip(".") or "1"
    inner_oz = str(raw.get("insideCuprumThickness") or "0.5").rstrip("0").rstrip(".") or "0.5"
    if inner_oz == ".5":
        inner_oz = "0.5"

    raw_stack: list[dict[str, Any]] = []
    for lam in sorted(lam_list, key=lambda x: int(x.get("sort") or 0)):
        ltype = int(lam.get("iaminationType") or 0)
        content = lam.get("content")
        if isinstance(content, str):
            try:
                content = json.loads(content)
            except json.JSONDecodeError:
                continue
        if not isinstance(content, dict):
            continue
        if ltype == 1:
            t = _parse_mm(content.get("LineThickness"), COPPER_THICKNESS_MM.get(outer_oz, 0.035))
            raw_stack.append({"kind": "copper", "thicknessMm": round(t, 4)})
        elif ltype == 2:
            mat = str(content.get("preMaterialType") or "Prepreg").strip()
            t = _parse_mm(content.get("preThickness"), 0.10)
            raw_stack.append({"kind": "prepreg", "material": mat, "thicknessMm": round(t, 5), "dk": _prepreg_dk(mat)})
        elif ltype == 3:
            t1 = _parse_mm(content.get("coreBoardThickness1"), COPPER_THICKNESS_MM.get(inner_oz, 0.0152))
            t2 = _parse_mm(content.get("coreBoardThickness2"), 0.50)
            t3 = _parse_mm(content.get("coreBoardThickness3"), COPPER_THICKNESS_MM.get(inner_oz, 0.0152))
            remark = str(content.get("coreBoardRemark") or "").strip()
            raw_stack.append({"kind": "copper", "thicknessMm": round(t1, 4)})
            raw_stack.append({
                "kind": "core",
                "material": "FR-4 Core",
                "remark": remark,
                "thicknessMm": round(t2, 5),
                "dk": CORE_DK_MULTI,
            })
            raw_stack.append({"kind": "copper", "thicknessMm": round(t3, 4)})
        elif ltype == 9:
            t = _parse_mm(content.get("lightPlateThickness"), 0.50)
            raw_stack.append({"kind": "core", "material": "FR-4 Core", "thicknessMm": round(t, 5), "dk": CORE_DK_MULTI})

    stack = _merge_consecutive_dielectrics(raw_stack)
    copper_count = sum(1 for item in stack if item["kind"] == "copper")
    if copper_count != layers:
        return None

    return {
        "code": code,
        "default": bool(raw.get("defaultFlag")),
        "fee": float(raw.get("fixedFee") or 0.0),
        "layers": layers,
        "boardThicknessMm": board_t,
        "outerCopper": outer_oz,
        "innerCopper": inner_oz,
        "source": "live",
        "stack": stack,
    }


def _two_layer_templates(board_t: float, outer_oz: str) -> list[dict[str, Any]]:
    cu = COPPER_THICKNESS_MM.get(outer_oz, 0.035)
    core_t = round(max(0.10, board_t - 2.0 * cu), 4)
    oz_tag = f"{outer_oz.replace('.', 'p')}oz"
    t_tag = f"{board_t:.1f}".replace(".", "p")
    return [{
        "code": f"JLC-2L-{t_tag}mm-{oz_tag}",
        "default": True,
        "fee": 0.0,
        "layers": 2,
        "boardThicknessMm": board_t,
        "outerCopper": outer_oz,
        "innerCopper": outer_oz,
        "source": "standard",
        "stack": [
            {"kind": "copper", "thicknessMm": cu},
            {"kind": "core", "material": "FR-4 Core", "thicknessMm": core_t, "dk": CORE_DK_2L},
            {"kind": "copper", "thicknessMm": cu},
        ],
    }]


def normalize_options(options: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = options if isinstance(options, dict) else {}
    try:
        layers = int(raw.get("layers", 4))
    except (TypeError, ValueError):
        layers = 4
    if layers not in SUPPORTED_LAYERS:
        layers = 4

    valid_t = THICKNESS_OPTIONS_BY_LAYER[layers]
    try:
        board_t = float(raw.get("boardThickness", 1.6))
    except (TypeError, ValueError):
        board_t = 1.6
    if board_t not in valid_t:
        board_t = 1.6 if 1.6 in valid_t else valid_t[0]

    outer_oz = str(raw.get("outerCopper", "1")).strip()
    if outer_oz not in ("1", "2"):
        outer_oz = "1"
    if layers >= 8 and outer_oz == "2":
        outer_oz = "1"

    inner_oz = str(raw.get("innerCopper", "0.5")).strip()
    if layers < 4:
        inner_oz = outer_oz
    elif inner_oz not in ("0.5", "1", "2"):
        inner_oz = "0.5"
    if layers >= 8 and inner_oz == "2":
        inner_oz = "1"

    template_code = str(raw.get("templateCode", "")).strip()

    return {
        "layers": layers,
        "boardThickness": board_t,
        "outerCopper": outer_oz,
        "innerCopper": inner_oz,
        "templateCode": template_code,
    }


def fetch_templates(options: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Fetch official JLCPCB stackup templates for the chosen PCB parameters."""
    cfg = normalize_options(options)
    layers = cfg["layers"]
    board_t = cfg["boardThickness"]
    outer_oz = cfg["outerCopper"]
    inner_oz = cfg["innerCopper"]

    if layers == 2:
        return _two_layer_templates(board_t, outer_oz)

    cache_key = (layers, board_t, outer_oz, inner_oz)
    with _CACHE_LOCK:
        cached = _CACHE.get(cache_key)
    if cached is not None:
        return cached

    templates: list[dict[str, Any]] = []
    try:
        payload = json.dumps({
            "stencilLayer": layers,
            "stencilPly": board_t,
            "cuprumThickness": float(outer_oz),
            "insideCuprumThickness": float(inner_oz),
            "plateType": 1,
        }).encode("utf-8")
        req = urllib.request.Request(
            JLCPCB_STACKUP_API,
            data=payload,
            headers={"User-Agent": USER_AGENT, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))
        seen: dict[str, dict[str, Any]] = {}
        for item in body.get("data") or []:
            parsed = _parse_jlcpcb_template(item)
            if not parsed:
                continue
            existing = seen.get(parsed["code"])
            if existing is None or (parsed["default"] and not existing["default"]):
                seen[parsed["code"]] = parsed
        templates = sorted(
            seen.values(),
            key=lambda t: (0 if t["default"] else 1, t["fee"], t["code"]),
        )
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        templates = []

    if not templates:
        fb = _FALLBACK_TEMPLATES.get(cache_key)
        if fb:
            templates = [dict(t) for t in fb]
        else:
            # Synthesize balanced fallback if exact combo isn't cached offline
            cu_out = COPPER_THICKNESS_MM.get(outer_oz, 0.035)
            cu_in = COPPER_THICKNESS_MM.get(inner_oz, 0.0152)
            pp_t = 0.1164
            pp_count = layers // 2
            core_count = (layers - 2) // 2
            rem = max(0.20, board_t - 2 * cu_out - (layers - 2) * cu_in - pp_count * pp_t)
            core_t = round(rem / max(1, core_count), 4)
            stack: list[dict[str, Any]] = [{"kind": "copper", "thicknessMm": cu_out}]
            for i in range(core_count):
                stack.append({"kind": "prepreg", "material": "2116*1", "thicknessMm": pp_t, "dk": 4.16})
                stack.append({"kind": "copper", "thicknessMm": cu_in})
                stack.append({"kind": "core", "material": "FR-4 Core", "thicknessMm": core_t, "dk": CORE_DK_MULTI})
                stack.append({"kind": "copper", "thicknessMm": cu_in})
            stack.append({"kind": "prepreg", "material": "2116*1", "thicknessMm": pp_t, "dk": 4.16})
            stack.append({"kind": "copper", "thicknessMm": cu_out})
            templates = [{
                "code": f"JLC-{layers}L-{str(board_t).replace('.', 'p')}mm-Offline",
                "default": True,
                "fee": 0.0,
                "layers": layers,
                "boardThicknessMm": board_t,
                "outerCopper": outer_oz,
                "innerCopper": inner_oz,
                "source": "offline",
                "stack": stack,
            }]

    if templates and templates[0].get("source") == "live":
        with _CACHE_LOCK:
            _CACHE[cache_key] = templates
    return templates


def resolve_stackup(
    options: dict[str, Any] | None = None,
    layer_roles: dict[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """Resolve (normalized_options, selected_template, all_templates, annotated_layers)."""
    cfg = normalize_options(options)
    templates = fetch_templates(cfg)
    selected = templates[0]
    if cfg["templateCode"]:
        for tmpl in templates:
            if tmpl["code"] == cfg["templateCode"]:
                selected = tmpl
                break
    cfg["templateCode"] = selected["code"]

    roles_map = layer_roles if isinstance(layer_roles, dict) else {}
    total_copper = selected["layers"]
    annotated: list[dict[str, Any]] = [
        {
            "name": "Top Solder",
            "category": "solder",
            "role": "SOLDER_MASK",
            "material": "Solder Resist",
            "thicknessMm": SOLDER_MASK_THICKNESS_MM,
            "dk": SOLDER_MASK_DK,
        }
    ]

    cu_idx = 0
    pp_idx = 0
    core_idx = 0
    for item in selected["stack"]:
        if item["kind"] == "copper":
            cu_idx += 1
            name = f"L{cu_idx}"
            if cu_idx == 1 or cu_idx == total_copper:
                role = "SIGNAL"
            else:
                requested = str(roles_map.get(name, "")).upper()
                role = requested if requested in ("SIGNAL", "INTERNAL_PLANE") else default_inner_role(cu_idx, total_copper)
            annotated.append({
                "name": name,
                "copperIndex": cu_idx,
                "category": "copper",
                "role": role,
                "material": "Copper",
                "thicknessMm": item["thicknessMm"],
                "dk": None,
                "editableRole": 1 < cu_idx < total_copper,
            })
        elif item["kind"] == "prepreg":
            pp_idx += 1
            annotated.append({
                "name": f"Prepreg {pp_idx}",
                "category": "prepreg",
                "role": "PREPREG",
                "material": item["material"],
                "thicknessMm": item["thicknessMm"],
                "dk": item["dk"],
            })
        else:
            core_idx += 1
            annotated.append({
                "name": f"Core {core_idx}" if total_copper > 4 else "Core",
                "category": "core",
                "role": "CORE",
                "material": item["material"],
                "thicknessMm": item["thicknessMm"],
                "dk": item["dk"],
            })

    annotated.append({
        "name": "Bottom Solder",
        "category": "solder",
        "role": "SOLDER_MASK",
        "material": "Solder Resist",
        "thicknessMm": SOLDER_MASK_THICKNESS_MM,
        "dk": SOLDER_MASK_DK,
    })
    return cfg, selected, templates, annotated


def suggested_filename(options: dict[str, Any] | None = None, template_code: str = "") -> str:
    cfg = normalize_options(options)
    code = template_code or cfg["templateCode"] or f"JLC_{cfg['layers']}L"
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", code).strip("_")
    t_str = f"{cfg['boardThickness']:.1f}".replace(".", "p")
    if f"{t_str}mm" in safe:
        return f"{safe}_L1-L{cfg['layers']}.stackup"
    if f"{cfg['layers']}L" in safe or safe.upper().startswith("JLC0") or safe.upper().startswith("JLC1"):
        return f"{safe}_{t_str}mm_L1-L{cfg['layers']}.stackup"
    return f"{safe}_{cfg['layers']}L_{t_str}mm_L1-L{cfg['layers']}.stackup"


def generate_stackup_text(
    options: dict[str, Any] | None = None,
    layer_roles: dict[str, str] | None = None,
) -> str:
    """Generate a native Altium Designer .stackup file with copper layers named L1, L2, L3..."""
    cfg, selected, _, annotated = resolve_stackup(options, layer_roles)
    total_copper = selected["layers"]
    master_id = _det_guid(f"master:{selected['code']}")
    sub_id = _det_guid(f"sub:{selected['code']}")
    stack_title = f"{selected['code']} ({selected['boardThicknessMm']}mm)"

    parts: list[tuple[str, str]] = [
        ("STACKUPVERSION", "1"),
        ("LAYERMASTERSTACK_V8ID", master_id),
        ("LAYERMASTERSTACK_V8NAME", "Master layer stack"),
        ("LAYERMASTERSTACK_V8ISFLEX", "False"),
        ("LAYERMASTERSTACK_V8SHOWTOPDIELECTRIC", "False"),
        ("LAYERMASTERSTACK_V8SHOWBOTTOMDIELECTRIC", "False"),
        ("LAYERMASTERSTACK_V8STYLE", "0"),
        ("DISPLAYUNIT", "0"),
        ("LAYERMASTERSTACK_V8ID", master_id),
        ("LAYERSUBSTACK_V8_0ID", sub_id),
        ("LAYERSUBSTACK_V8_0NAME", stack_title),
        ("LAYERSUBSTACK_V8_0ISFLEX", "False"),
        ("LAYERSUBSTACK_V8_0TYPE", "0"),
        ("LAYERSUBSTACK_V8_0SHOWTOPDIELECTRIC", "False"),
        ("LAYERSUBSTACK_V8_0SHOWBOTTOMDIELECTRIC", "False"),
    ]

    v8_idx = 0

    def add_layer(
        *,
        name: str,
        seed: str,
        layer_id: int | None = None,
        layer_type: str | None = None,
        extra: list[tuple[str, str]] | None = None,
    ) -> None:
        nonlocal v8_idx
        p = f"LAYER_V8_{v8_idx}"
        v8_idx += 1
        if layer_id is not None:
            parts.append((f"{p}LAYERID", str(layer_id)))
        if layer_type is not None:
            parts.append((f"{p}TYPE", layer_type))
        parts.append((f"{p}ID", _det_guid(seed)))
        parts.append((f"{p}NAME", name))
        parts.append((f"{p}_{sub_id}CONTEXT", "0"))
        if extra:
            for k, v in extra:
                parts.append((f"{p}{k}", v))

    # Mechanical layers 32..1 first (matching native Altium Layer Stack Manager presets)
    for m in range(32, 0, -1):
        add_layer(
            name=f"Mechanical {m}",
            seed=f"mech-{m}",
            layer_id=16908288 + m,
            extra=[("MECHENABLED", "True" if m == 1 else "False")],
        )

    # Top non-copper layers
    add_layer(name="Top Paste", seed="top-paste", layer_id=16973832)
    add_layer(name="Top Overlay", seed="top-overlay", layer_id=16973830)
    add_layer(
        name="Top Solder",
        seed="top-solder",
        layer_id=16973834,
        extra=[
            ("DIELTYPE", "3"),
            ("DIELCONST", str(SOLDER_MASK_DK)),
            ("DIELHEIGHT", _fmt_mm(SOLDER_MASK_THICKNESS_MM)),
            ("DIELMATERIAL", "Solder Resist"),
        ],
    )

    first_diel_emitted = False
    for entry in annotated:
        cat = entry["category"]
        if cat == "solder":
            continue
        if cat == "copper":
            cu_num = entry["copperIndex"]
            thick = _fmt_mm(entry["thicknessMm"])
            if cu_num == 1:
                add_layer(
                    name=entry["name"],  # L1
                    seed="cu-L1",
                    layer_id=16777217,
                    extra=[("COPTHICK", thick), ("COMPONENTPLACEMENT", "1")],
                )
            elif cu_num == total_copper:
                add_layer(
                    name=entry["name"],  # L2 / L4 / L6 / ...
                    seed=f"cu-L{cu_num}",
                    layer_id=16842751,
                    extra=[("COPTHICK", thick), ("COMPONENTPLACEMENT", "2")],
                )
            elif entry["role"] == "INTERNAL_PLANE":
                add_layer(
                    name=entry["name"],  # L2, L3...
                    seed=f"cu-plane-L{cu_num}",
                    layer_type="INTERNAL_PLANE",
                    extra=[("COPTHICK", thick), ("PULLBACKDISTANCE", "0.4mm")],
                )
            else:
                add_layer(
                    name=entry["name"],  # L2, L3...
                    seed=f"cu-sig-L{cu_num}",
                    layer_type="SIGNAL",
                    extra=[("COPTHICK", thick), ("COMPONENTPLACEMENT", "0")],
                )
        else:
            diel_type = "2" if cat == "prepreg" else "1"
            extra = [
                ("DIELTYPE", diel_type),
                ("DIELCONST", f"{entry['dk']:.3g}"),
                ("DIELHEIGHT", _fmt_mm(entry["thicknessMm"])),
                ("DIELMATERIAL", entry["material"]),
            ]
            if not first_diel_emitted:
                first_diel_emitted = True
                add_layer(name=entry["name"], seed=f"diel-0:{entry['name']}", layer_id=17039361, extra=extra)
            else:
                add_layer(name=entry["name"], seed=f"diel-{v8_idx}:{entry['name']}", layer_type="DIELECTRIC", extra=extra)

    # Bottom non-copper layers
    add_layer(
        name="Bottom Solder",
        seed="bot-solder",
        layer_id=16973835,
        extra=[
            ("DIELTYPE", "3"),
            ("DIELCONST", str(SOLDER_MASK_DK)),
            ("DIELHEIGHT", _fmt_mm(SOLDER_MASK_THICKNESS_MM)),
            ("DIELMATERIAL", "Solder Resist"),
        ],
    )
    add_layer(name="Bottom Overlay", seed="bot-overlay", layer_id=16973831)
    add_layer(name="Bottom Paste", seed="bot-paste", layer_id=16973833)

    return "|" + "|".join(f"{k}={v}" for k, v in parts) + "|"


def preview_stackup(
    options: dict[str, Any] | None = None,
    layer_roles: dict[str, str] | None = None,
) -> dict[str, Any]:
    cfg, selected, templates, annotated = resolve_stackup(options, layer_roles)
    total_mm = round(sum(layer["thicknessMm"] for layer in annotated), 4)
    core_stack_mm = round(sum(layer["thicknessMm"] for layer in annotated if layer["category"] != "solder"), 4)
    return {
        "options": cfg,
        "selected": {
            "code": selected["code"],
            "default": selected["default"],
            "fee": selected["fee"],
            "layers": selected["layers"],
            "boardThicknessMm": selected["boardThicknessMm"],
            "outerCopper": selected["outerCopper"],
            "innerCopper": selected["innerCopper"],
            "source": selected["source"],
        },
        "templates": [
            {
                "code": t["code"],
                "default": t["default"],
                "fee": t["fee"],
                "source": t["source"],
            }
            for t in templates
        ],
        "layers": annotated,
        "totalThicknessMm": total_mm,
        "copperAndDielectricMm": core_stack_mm,
        "thicknessChoices": list(THICKNESS_OPTIONS_BY_LAYER[cfg["layers"]]),
        "filename": suggested_filename(cfg, selected["code"]),
    }


def export_stackup(
    target_path: str | Path,
    options: dict[str, Any] | None = None,
    layer_roles: dict[str, str] | None = None,
) -> dict[str, Any]:
    cfg, selected, _, annotated = resolve_stackup(options, layer_roles)
    filename = suggested_filename(cfg, selected["code"])
    dest = Path(target_path).expanduser()
    if dest.exists() and dest.is_dir():
        dest = dest / filename
    elif not dest.suffix:
        dest = dest / filename
    elif dest.suffix.lower() != ".stackup":
        dest = dest.with_suffix(".stackup")
    dest.parent.mkdir(parents=True, exist_ok=True)
    text = generate_stackup_text(cfg, layer_roles)
    payload = text.encode("utf-8")
    dest.write_bytes(payload)
    return {
        "path": str(dest),
        "folder": str(dest.parent),
        "filename": dest.name,
        "bytes": len(payload),
        "code": selected["code"],
        "layerCount": selected["layers"],
        "totalThicknessMm": round(sum(l["thicknessMm"] for l in annotated), 4),
    }


STANDARD_PRESETS: tuple[dict[str, Any], ...] = (
    {"layers": 2, "boardThickness": 1.6, "outerCopper": "1"},
    {"layers": 2, "boardThickness": 1.6, "outerCopper": "2"},
    {"layers": 4, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5", "templateCode": "JLC04161H-7628"},
    {"layers": 4, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5", "templateCode": "JLC04161H-3313"},
    {"layers": 4, "boardThickness": 1.2, "outerCopper": "1", "innerCopper": "0.5"},
    {"layers": 6, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5", "templateCode": "JLC06161H-3313"},
    {"layers": 8, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5"},
)


def export_preset_pack(directory: str | Path) -> list[dict[str, Any]]:
    dest_dir = Path(directory).expanduser()
    dest_dir.mkdir(parents=True, exist_ok=True)
    return [export_stackup(dest_dir, preset) for preset in STANDARD_PRESETS]
