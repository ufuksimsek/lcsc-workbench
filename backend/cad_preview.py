"""Read the official EasyEDA drawings for a single catalog entry."""

import base64
import json
import math
import re
from urllib.error import HTTPError
from functools import lru_cache
from xml.etree import ElementTree

import catalog

SVG = "{http://www.w3.org/2000/svg}"
SVG_SHAPES = {SVG + tag for tag in ("path", "rect", "circle", "ellipse", "line", "polyline", "polygon")}
MAX_DRAWING_BYTES = 768_000
EASYEDA_MM = 0.254
_NUM_RE = re.compile(r"-?\d+(?:\.\d+)?")
_ARC_RE = re.compile(
    r"M\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*"
    r"A\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)[,\s]+"
    r"([01])[,\s]+([01])[,\s]+(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)",
    re.I,
)


def _float(value, default=0.0):
    try:
        parsed = float(value)
        return parsed if math.isfinite(parsed) else default
    except (TypeError, ValueError):
        return default


def _svg_arc_points(path_str, ox, oy, segments=20):
    match = _ARC_RE.search(path_str or "")
    if not match:
        return []
    x1, y1, rx, ry, rot_deg, large_arc, sweep, x2, y2 = (float(v) for v in match.groups())
    rx, ry = abs(rx), abs(ry)
    if rx <= 1e-6 or ry <= 1e-6 or (abs(x1 - x2) < 1e-6 and abs(y1 - y2) < 1e-6):
        return []
    phi = math.radians(rot_deg)
    cos_p, sin_p = math.cos(phi), math.sin(phi)
    dx2, dy2 = (x1 - x2) / 2.0, (y1 - y2) / 2.0
    x1p = cos_p * dx2 + sin_p * dy2
    y1p = -sin_p * dx2 + cos_p * dy2
    lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
    if lam > 1.0:
        scale = math.sqrt(lam)
        rx *= scale
        ry *= scale
    num = max(0.0, rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p)
    den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
    if den <= 1e-12:
        return []
    coef = math.sqrt(num / den) * (-1.0 if int(large_arc) == int(sweep) else 1.0)
    cxp = coef * (rx * y1p) / ry
    cyp = coef * -(ry * x1p) / rx
    cx = cos_p * cxp - sin_p * cyp + (x1 + x2) / 2.0
    cy = sin_p * cxp + cos_p * cyp + (y1 + y2) / 2.0

    def vec_angle(ux, uy, vx, vy):
        dot = ux * vx + uy * vy
        mag = math.hypot(ux, uy) * math.hypot(vx, vy)
        if mag <= 1e-12:
            return 0.0
        ang = math.acos(max(-1.0, min(1.0, dot / mag)))
        return -ang if (ux * vy - uy * vx) < 0 else ang

    vx1, vy1 = (x1p - cxp) / rx, (y1p - cyp) / ry
    vx2, vy2 = (-x1p - cxp) / rx, (-y1p - cyp) / ry
    theta1 = vec_angle(1.0, 0.0, vx1, vy1)
    dtheta = vec_angle(vx1, vy1, vx2, vy2)
    if not int(sweep) and dtheta > 0:
        dtheta -= 2.0 * math.pi
    elif int(sweep) and dtheta < 0:
        dtheta += 2.0 * math.pi

    pts = []
    for i in range(segments + 1):
        t = theta1 + dtheta * (i / segments)
        ex, ey = rx * math.cos(t), ry * math.sin(t)
        px = cos_p * ex - sin_p * ey + cx
        py = sin_p * ex + cos_p * ey + cy
        pts.append([round((px - ox) * EASYEDA_MM, 4), round(-(py - oy) * EASYEDA_MM, 4)])
    return pts


def _svgnode_center_mm(node, ox, oy):
    xs, ys = [], []
    for child in node.get("childNodes") or []:
        attrs = child.get("attrs") or {}
        raw = attrs.get("points") or attrs.get("d") or ""
        nums = [float(v) for v in _NUM_RE.findall(str(raw))]
        for i in range(0, len(nums) - 1, 2):
            xs.append(nums[i])
            ys.append(nums[i + 1])
    if len(xs) >= 2:
        cx = (min(xs) + max(xs)) / 2.0
        cy = (min(ys) + max(ys)) / 2.0
        return (cx - ox) * EASYEDA_MM, -(cy - oy) * EASYEDA_MM
    return None


def extract_easyeda_footprint(data):
    """Extract normalized footprint geometry (mm, PCB origin 0,0, Y-up) from EasyEDA packageDetail.dataStr."""
    if not isinstance(data, dict):
        return None
    head = data.get("head") or {}
    ox = _float(head.get("x"), 0.0)
    oy = _float(head.get("y"), 0.0)
    pads = []
    holes = []
    tracks = []
    arcs = []

    pad_layers = {"1": "top", "2": "bottom", "11": "multi"}
    silk_layers = {"3": "topSilk", "4": "bottomSilk", "13": "fab"}
    pad_shapes = {"RECT": "rect", "OVAL": "oval", "ELLIPSE": "ellipse", "POLYGON": "polygon"}

    for shape in data.get("shape") or []:
        if not isinstance(shape, str):
            continue
        parts = shape.split("~")
        kind = parts[0]
        if kind == "PAD" and len(parts) >= 12:
            layer = pad_layers.get(parts[6])
            if not layer:
                continue
            p_shape = pad_shapes.get(parts[1].upper(), "rect")
            cx = (_float(parts[2]) - ox) * EASYEDA_MM
            cy = -(_float(parts[3]) - oy) * EASYEDA_MM
            w = abs(_float(parts[4])) * EASYEDA_MM
            h = abs(_float(parts[5])) * EASYEDA_MM
            hole = abs(_float(parts[9])) * 2.0 * EASYEDA_MM
            rot = _float(parts[11])
            slot = abs(_float(parts[13])) * EASYEDA_MM if len(parts) > 13 else 0.0
            plated = (parts[15].upper() != "N") if len(parts) > 15 and parts[15] else True
            pad = {
                "shape": p_shape,
                "x": round(cx, 4),
                "y": round(cy, 4),
                "w": round(w, 4),
                "h": round(h, 4),
                "rot": round(rot, 2),
                "layer": layer,
                "hole": round(hole, 4),
                "plated": plated,
            }
            if slot > 0.01:
                pad["slot"] = round(slot, 4)
            if p_shape == "polygon" and parts[10]:
                nums = [float(v) for v in _NUM_RE.findall(parts[10])]
                pts = [
                    [round((nums[i] - ox) * EASYEDA_MM, 4), round(-(nums[i + 1] - oy) * EASYEDA_MM, 4)]
                    for i in range(0, len(nums) - 1, 2)
                ]
                if len(pts) >= 3:
                    pad["points"] = pts
                    pad["rot"] = 0.0
            if pad["w"] > 0 or pad["h"] > 0 or pad.get("points"):
                pads.append(pad)
        elif kind == "HOLE" and len(parts) >= 4:
            cx = (_float(parts[1]) - ox) * EASYEDA_MM
            cy = -(_float(parts[2]) - oy) * EASYEDA_MM
            diam = abs(_float(parts[3])) * 2.0 * EASYEDA_MM
            if diam > 0.05:
                holes.append({"x": round(cx, 4), "y": round(cy, 4), "d": round(diam, 4)})
        elif kind == "TRACK" and len(parts) >= 5:
            layer = silk_layers.get(parts[2])
            if not layer:
                continue
            w = max(0.08, abs(_float(parts[1])) * EASYEDA_MM)
            nums = [float(v) for v in _NUM_RE.findall(parts[4])]
            pts = [
                [round((nums[i] - ox) * EASYEDA_MM, 4), round(-(nums[i + 1] - oy) * EASYEDA_MM, 4)]
                for i in range(0, len(nums) - 1, 2)
            ]
            if len(pts) >= 2:
                tracks.append({"layer": layer, "w": round(w, 4), "points": pts})
        elif kind == "CIRCLE" and len(parts) >= 6:
            layer = silk_layers.get(parts[5])
            if not layer:
                continue
            cx = (_float(parts[1]) - ox) * EASYEDA_MM
            cy = -(_float(parts[2]) - oy) * EASYEDA_MM
            r = abs(_float(parts[3])) * EASYEDA_MM
            w = max(0.08, abs(_float(parts[4])) * EASYEDA_MM)
            if r > 0.01:
                arcs.append({
                    "layer": layer,
                    "w": round(w, 4),
                    "x": round(cx, 4),
                    "y": round(cy, 4),
                    "r": round(r, 4),
                    "start": 0.0,
                    "end": 360.0,
                })
        elif kind == "ARC" and len(parts) >= 5:
            layer = silk_layers.get(parts[2])
            if not layer:
                continue
            w = max(0.08, abs(_float(parts[1])) * EASYEDA_MM)
            pts = _svg_arc_points(parts[4], ox, oy)
            if len(pts) >= 2:
                tracks.append({"layer": layer, "w": round(w, 4), "points": pts})
        elif kind == "RECT" and len(parts) >= 6:
            layer = silk_layers.get(parts[5])
            if not layer:
                continue
            rx = (_float(parts[1]) - ox) * EASYEDA_MM
            ry = -(_float(parts[2]) - oy) * EASYEDA_MM
            rw = abs(_float(parts[3])) * EASYEDA_MM
            rh = abs(_float(parts[4])) * EASYEDA_MM
            w = max(0.08, abs(_float(parts[8])) * EASYEDA_MM) if len(parts) > 8 else 0.15
            if rw > 0.01 and rh > 0.01:
                pts = [
                    [round(rx, 4), round(ry, 4)],
                    [round(rx + rw, 4), round(ry, 4)],
                    [round(rx + rw, 4), round(ry - rh, 4)],
                    [round(rx, 4), round(ry - rh, 4)],
                    [round(rx, 4), round(ry, 4)],
                ]
                tracks.append({"layer": layer, "w": round(w, 4), "points": pts})

    has_silk = any(t["layer"] == "topSilk" for t in tracks) or any(a["layer"] == "topSilk" for a in arcs)
    if has_silk:
        tracks = [t for t in tracks if t["layer"] != "fab"]
        arcs = [a for a in arcs if a["layer"] != "fab"]

    if not pads and not holes and not tracks and not arcs:
        return None
    return {"pads": pads, "holes": holes, "tracks": tracks, "arcs": arcs}


def _easyeda_model_transform(node, data, footprint):
    head = data.get("head") or {}
    ox = _float(head.get("x"), 0.0)
    oy = _float(head.get("y"), 0.0)
    attrs = node.get("attrs") or {}
    rot_nums = [float(v) for v in _NUM_RE.findall(str(attrs.get("c_rotation", "")))]
    rotation = [rot_nums[i] if i < len(rot_nums) else 0.0 for i in range(3)]
    tz = _float(attrs.get("z"), 0.0) * EASYEDA_MM

    center = _svgnode_center_mm(node, ox, oy)
    if center is not None:
        tx, ty = center
    else:
        origin_nums = [float(v) for v in _NUM_RE.findall(str(attrs.get("c_origin", "")))]
        if len(origin_nums) >= 2:
            tx = (origin_nums[0] - ox) * EASYEDA_MM
            ty = -(origin_nums[1] - oy) * EASYEDA_MM
            if footprint and footprint.get("pads"):
                px = [p["x"] for p in footprint["pads"]]
                py = [p["y"] for p in footprint["pads"]]
                pcx = (min(px) + max(px)) / 2.0
                pcy = (min(py) + max(py)) / 2.0
                span = max(max(px) - min(px), max(py) - min(py), 10.0)
                if math.hypot(tx - pcx, ty - pcy) > span * 3.0:
                    tx, ty = 0.0, 0.0
        else:
            tx, ty = 0.0, 0.0
    return [round(v, 3) for v in rotation], [round(tx, 4), round(ty, 4), round(tz, 4)]


def drawing_image(markup):
    if not isinstance(markup, str):
        return None
    raw = markup.encode("utf-8")
    if not raw or len(raw) > MAX_DRAWING_BYTES or b"<!" in raw:
        return None
    try:
        root = ElementTree.fromstring(raw)
        bounds = tuple(map(float, root.get("viewBox", "").replace(",", " ").split()))
    except (ElementTree.ParseError, ValueError):
        return None
    if root.tag != SVG + "svg" or len(bounds) != 4 or not all(map(math.isfinite, bounds)):
        return None
    if not (0 < bounds[2] <= 500_000 and 0 < bounds[3] <= 500_000):
        return None
    if any(node.tag in {SVG + "script", SVG + "foreignObject"} for node in root.iter()):
        return None
    if not any(node.tag in SVG_SHAPES for node in root.iter()):
        return None
    return "data:image/svg+xml;base64," + base64.b64encode(raw).decode("ascii")


@lru_cache(maxsize=16)
def drawings(code):
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    api = f"https://easyeda.com/api/products/{code}/svgs"
    payload = json.loads(catalog.download(api, limit=4_000_000))
    records = payload.get("result")
    symbols = []
    footprint = None
    if not isinstance(records, list):
        if payload.get("success"):
            return {"symbol": None, "symbols": [], "footprint": None}
        raise RuntimeError("Could not load the EasyEDA drawings.")
    for record in records:
        if not isinstance(record, dict):
            continue
        doc_type = record.get("docType")
        if doc_type in (2, 6):
            image = drawing_image(record.get("svg"))
            if image:
                symbols.append(image)
        elif doc_type == 4 and not footprint:
            footprint = drawing_image(record.get("svg"))
    return {"symbol": symbols[0] if symbols else None, "symbols": symbols, "footprint": footprint}


@lru_cache(maxsize=4)
def easyeda_model(code):
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    try:
        payload = json.loads(catalog.download(
            f"https://easyeda.com/api/products/{code}/components?version=6.4.19.5",
            limit=6_000_000,
        ))
    except HTTPError as error:
        if error.code == 404:
            return None
        raise
    result = payload.get("result") or {}
    if not payload.get("success") and not result:
        raise RuntimeError("EasyEDA could not load the component.")
    data = (result.get("packageDetail") or {}).get("dataStr") or {}
    if isinstance(data, str):
        data = json.loads(data)
    footprint = extract_easyeda_footprint(data)
    for shape in data.get("shape", []):
        if not isinstance(shape, str) or not shape.startswith("SVGNODE~"):
            continue
        try:
            node = json.JSONDecoder().raw_decode(shape[8:].lstrip())[0]
            attributes = node.get("attrs", {})
        except (ValueError, AttributeError):
            continue
        identifier = attributes.get("uuid", "")
        if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{32}", identifier, re.I):
            continue
        try:
            raw = catalog.download(f"https://modules.easyeda.com/3dmodel/{identifier}", limit=8_000_000)
        except HTTPError as error:
            if error.code == 404:
                continue
            raise
        if not re.search(rb"(?m)^v[ \t]+", raw):
            continue
        rotation, translation = _easyeda_model_transform(node, data, footprint)
        payload_out = {
            "source": "EasyEDA",
            "models": [{
                "format": "obj",
                "data": base64.b64encode(raw).decode("ascii"),
                "rotation": rotation,
                "translation": translation,
                "normalize": True,
            }],
        }
        if footprint:
            payload_out["footprint"] = footprint
        return payload_out
    return None
