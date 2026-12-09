"""Read the official EasyEDA drawings for a single catalog entry."""

import base64
import json
import math
import re
from collections import Counter
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from functools import lru_cache
from xml.etree import ElementTree

import catalog

SVG = "{http://www.w3.org/2000/svg}"
SVG_SHAPES = {SVG + tag for tag in ("path", "rect", "circle", "ellipse", "line", "polyline", "polygon")}
MAX_DRAWING_BYTES = 768_000
EASYEDA_MM = 0.254
MIL_MM = 0.0254
PRO_PRODUCT_SEARCH_API = "https://pro.easyeda.com/api/v2/eda/product/search"
PRO_COMPONENTS_BY_IDS_API = "https://pro.easyeda.com/api/components/searchByIds"
_RAW_SVG_META = {}
_NUM_RE = re.compile(r"-?\d+(?:\.\d+)?")
_PRE_RE = re.compile(r"(?:^|`)pre`([^`]+)")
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
                "num": str(parts[8] or "").strip(),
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

    # Extract 3D body 2D outline polygon/bounds from SVGNODE if available (for Altium-style 2D preview)
    body_outline = []
    for shape in data.get("shape") or []:
        if not isinstance(shape, str) or not shape.startswith("SVGNODE~"):
            continue
        try:
            node = json.JSONDecoder().raw_decode(shape[8:].lstrip())[0]
        except ValueError:
            continue
        for child in node.get("childNodes") or []:
            attrs = child.get("attrs") or {}
            raw_pts = attrs.get("points") or ""
            nums = [float(v) for v in _NUM_RE.findall(str(raw_pts))]
            if len(nums) >= 6:
                pts = [
                    [round((nums[i] - ox) * EASYEDA_MM, 4), round(-(nums[i + 1] - oy) * EASYEDA_MM, 4)]
                    for i in range(0, len(nums) - 1, 2)
                ]
                if len(pts) >= 3:
                    body_outline.append(pts)
        if body_outline:
            break

    if not pads and not holes and not tracks and not arcs:
        return None
    out = {"pads": pads, "holes": holes, "tracks": tracks, "arcs": arcs}
    if body_outline:
        out["bodyOutline"] = body_outline
    return out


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


def _svg_path_polylines(path_str, ox, oy):
    """Parse an SVG path d-string into one or more polylines in mm (Y-up), splitting on M/m subpaths."""
    tokens = re.findall(r"[MmLlHhVvAaZz]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?", path_str or "")
    if not tokens:
        return []
    polylines = []
    cur = []
    x = y = sx = sy = 0.0
    cmd = None
    i = 0

    def to_mm(px, py):
        return [round((px - ox) * EASYEDA_MM, 4), round(-(py - oy) * EASYEDA_MM, 4)]

    def flush():
        nonlocal cur
        if len(cur) >= 2:
            polylines.append(cur)
        cur = []

    def is_num(tok):
        return bool(tok) and tok[0] not in "MmLlHhVvAaZz"

    while i < len(tokens):
        if not is_num(tokens[i]):
            cmd = tokens[i]
            i += 1
            if cmd in ("Z", "z"):
                if cur and (abs(x - sx) > 1e-4 or abs(y - sy) > 1e-4):
                    x, y = sx, sy
                    cur.append(to_mm(x, y))
                flush()
                continue
        if cmd in ("M", "m"):
            if i + 1 >= len(tokens) or not (is_num(tokens[i]) and is_num(tokens[i + 1])):
                break
            flush()
            nx, ny = float(tokens[i]), float(tokens[i + 1])
            i += 2
            x, y = (x + nx, y + ny) if cmd == "m" else (nx, ny)
            sx, sy = x, y
            cur = [to_mm(x, y)]
            cmd = "l" if cmd == "m" else "L"
        elif cmd in ("L", "l"):
            if i + 1 >= len(tokens) or not (is_num(tokens[i]) and is_num(tokens[i + 1])):
                break
            nx, ny = float(tokens[i]), float(tokens[i + 1])
            i += 2
            x, y = (x + nx, y + ny) if cmd == "l" else (nx, ny)
            cur.append(to_mm(x, y))
        elif cmd in ("H", "h"):
            if i >= len(tokens) or not is_num(tokens[i]):
                break
            nx = float(tokens[i])
            i += 1
            x = x + nx if cmd == "h" else nx
            cur.append(to_mm(x, y))
        elif cmd in ("V", "v"):
            if i >= len(tokens) or not is_num(tokens[i]):
                break
            ny = float(tokens[i])
            i += 1
            y = y + ny if cmd == "v" else ny
            cur.append(to_mm(x, y))
        elif cmd in ("A", "a"):
            if i + 6 >= len(tokens) or not all(is_num(tokens[i + k]) for k in range(7)):
                break
            rx, ry, rot_deg = float(tokens[i]), float(tokens[i + 1]), float(tokens[i + 2])
            large_arc, sweep = int(float(tokens[i + 3])), int(float(tokens[i + 4]))
            nx, ny = float(tokens[i + 5]), float(tokens[i + 6])
            i += 7
            ex, ey = (x + nx, y + ny) if cmd == "a" else (nx, ny)
            arc_d = f"M {x} {y} A {rx} {ry} {rot_deg} {large_arc} {sweep} {ex} {ey}"
            arc_pts = _svg_arc_points(arc_d, ox, oy)
            if arc_pts:
                if cur:
                    cur.extend(arc_pts[1:])
                else:
                    cur = list(arc_pts)
            else:
                cur.append(to_mm(ex, ey))
            x, y = ex, ey
        else:
            i += 1
    flush()
    return polylines


def _designator_from_svg(markup):
    if not isinstance(markup, str):
        return ""
    match = re.search(r'c_para="([^"]+)"', markup)
    if not match:
        return ""
    pre_match = _PRE_RE.search(match.group(1))
    if not pre_match:
        return ""
    clean = re.sub(r"[^A-Za-z0-9_?]", "", pre_match.group(1).strip())
    if not clean:
        return ""
    return clean if clean.endswith("?") else clean + "?"


def extract_footprint_from_svg(markup):
    """Extract normalized footprint geometry (mm, PCB origin 0,0, Y-up) from EasyEDA docType=4 SVG."""
    if not isinstance(markup, str) or "<svg" not in markup:
        return None
    try:
        root = ElementTree.fromstring(markup.encode("utf-8"))
    except ElementTree.ParseError:
        return None

    ox, oy = 0.0, 0.0
    main_group = None
    for el in root:
        if el.tag == SVG + "g" and el.get("c_origin"):
            nums = [float(v) for v in _NUM_RE.findall(el.get("c_origin", ""))]
            if len(nums) >= 2:
                ox, oy = nums[0], nums[1]
            main_group = el
            break
    if main_group is None:
        main_group = root

    pad_layers = {"1": "top", "2": "bottom", "11": "multi"}
    silk_layers = {"3": "topSilk", "4": "bottomSilk", "13": "fab"}
    pad_shapes = {"RECT": "rect", "OVAL": "oval", "ELLIPSE": "ellipse", "POLYGON": "polygon"}

    pads = []
    holes = []
    tracks = []
    arcs = []

    def to_mm(px, py):
        return [round((px - ox) * EASYEDA_MM, 4), round(-(py - oy) * EASYEDA_MM, 4)]

    for el in main_group:
        tag = el.tag[len(SVG):] if el.tag.startswith(SVG) else el.tag
        part_id = el.get("c_partid")
        if tag == "g" and part_id == "part_pad":
            layer = pad_layers.get(el.get("layerid", ""))
            if not layer:
                continue
            orig = [float(v) for v in _NUM_RE.findall(el.get("c_origin", ""))]
            if len(orig) < 2:
                continue
            cx, cy = to_mm(orig[0], orig[1])
            w = abs(_float(el.get("c_width"))) * EASYEDA_MM
            h = abs(_float(el.get("c_height"))) * EASYEDA_MM
            rot = _float(el.get("c_rotation"))
            p_shape = pad_shapes.get((el.get("c_shape") or "RECT").upper(), "rect")
            plated = (el.get("plated") or "Y").strip().upper() != "N"
            num = (el.get("number") or "").strip()
            hole = 0.0
            slot = 0.0
            poly_pts = None

            for ch in el:
                ch_tag = ch.tag[len(SVG):] if ch.tag.startswith(SVG) else ch.tag
                if ch.get("c_padhole") == "1":
                    if ch_tag == "circle":
                        hole = abs(_float(ch.get("r"))) * 2.0 * EASYEDA_MM
                    elif ch_tag in ("polyline", "path"):
                        sw = abs(_float(ch.get("stroke-width"))) * EASYEDA_MM
                        raw = ch.get("points") or ch.get("d") or ""
                        pnums = [float(v) for v in _NUM_RE.findall(raw)]
                        if sw > 0.05:
                            hole = sw
                            if len(pnums) >= 4:
                                dist = math.hypot(pnums[2] - pnums[0], pnums[3] - pnums[1]) * EASYEDA_MM
                                slot = dist + sw
                elif p_shape == "polygon" and ch_tag == "polygon" and not ch.get("layerid"):
                    pnums = [float(v) for v in _NUM_RE.findall(ch.get("points") or "")]
                    pts = [to_mm(pnums[i], pnums[i + 1]) for i in range(0, len(pnums) - 1, 2)]
                    if len(pts) >= 3:
                        poly_pts = pts

            pad = {
                "shape": p_shape,
                "x": cx,
                "y": cy,
                "w": round(w, 4),
                "h": round(h, 4),
                "rot": round(rot, 2),
                "layer": layer,
                "hole": round(hole, 4),
                "plated": plated,
                "num": num,
            }
            if slot > 0.01:
                pad["slot"] = round(slot, 4)
            if poly_pts:
                pad["points"] = poly_pts
                pad["rot"] = 0.0
            if pad["w"] > 0 or pad["h"] > 0 or pad.get("points"):
                pads.append(pad)
        elif tag == "g" and part_id == "part_hole":
            for ch in el:
                ch_tag = ch.tag[len(SVG):] if ch.tag.startswith(SVG) else ch.tag
                if ch_tag == "circle":
                    diam = abs(_float(ch.get("r"))) * 2.0 * EASYEDA_MM
                    if diam > 0.05:
                        cx, cy = to_mm(_float(ch.get("cx")), _float(ch.get("cy")))
                        holes.append({"x": cx, "y": cy, "d": round(diam, 4)})
        else:
            layer = silk_layers.get(el.get("layerid", ""))
            if not layer:
                continue
            w = max(0.08, abs(_float(el.get("stroke-width"), 0.6)) * EASYEDA_MM)
            if tag in ("polyline", "polygon"):
                pnums = [float(v) for v in _NUM_RE.findall(el.get("points") or "")]
                pts = [to_mm(pnums[i], pnums[i + 1]) for i in range(0, len(pnums) - 1, 2)]
                if tag == "polygon" and len(pts) >= 3 and pts[0] != pts[-1]:
                    pts.append(pts[0])
                if len(pts) >= 2:
                    tracks.append({"layer": layer, "w": round(w, 4), "points": pts})
            elif tag == "line":
                pts = [
                    to_mm(_float(el.get("x1")), _float(el.get("y1"))),
                    to_mm(_float(el.get("x2")), _float(el.get("y2"))),
                ]
                tracks.append({"layer": layer, "w": round(w, 4), "points": pts})
            elif tag == "rect":
                rx, ry = _float(el.get("x")), _float(el.get("y"))
                rw, rh = abs(_float(el.get("width"))), abs(_float(el.get("height")))
                if rw > 0.05 and rh > 0.05:
                    pts = [
                        to_mm(rx, ry),
                        to_mm(rx + rw, ry),
                        to_mm(rx + rw, ry + rh),
                        to_mm(rx, ry + rh),
                        to_mm(rx, ry),
                    ]
                    tracks.append({"layer": layer, "w": round(w, 4), "points": pts})
            elif tag == "circle":
                r = abs(_float(el.get("r"))) * EASYEDA_MM
                if r > 0.01:
                    cx, cy = to_mm(_float(el.get("cx")), _float(el.get("cy")))
                    arcs.append({"layer": layer, "w": round(w, 4), "x": cx, "y": cy, "r": round(r, 4), "start": 0.0, "end": 360.0})
            elif tag == "path":
                d = el.get("d") or ""
                for pts in _svg_path_polylines(d, ox, oy):
                    tracks.append({"layer": layer, "w": round(w, 4), "points": pts})

    has_silk = any(t["layer"] == "topSilk" for t in tracks) or any(a["layer"] == "topSilk" for a in arcs)
    if has_silk:
        tracks = [t for t in tracks if t["layer"] != "fab"]
        arcs = [a for a in arcs if a["layer"] != "fab"]

    if not pads and not holes and not tracks and not arcs:
        return None
    return {"pads": pads, "holes": holes, "tracks": tracks, "arcs": arcs}


def extract_symbol_pins(markup):
    """Extract pin coordinates, numbers, and names from an EasyEDA symbol SVG."""
    if not isinstance(markup, str) or "<svg" not in markup:
        return None
    try:
        root = ElementTree.fromstring(markup.encode("utf-8"))
        vb = [float(v) for v in root.get("viewBox", "").replace(",", " ").split()]
    except (ElementTree.ParseError, ValueError):
        return None
    if len(vb) != 4 or not all(map(math.isfinite, vb)) or vb[2] <= 0 or vb[3] <= 0:
        return None
    pins = []
    for el in root.iter(SVG + "g"):
        if el.get("c_partid") != "part_pin":
            continue
        orig = [float(v) for v in _NUM_RE.findall(el.get("c_origin") or "")]
        if len(orig) < 2:
            continue
        x1, y1 = orig[0], orig[1]
        num = (el.get("c_spicepin") or "").strip()
        rot = _float(el.get("c_rotation"), 0.0) % 360.0
        # Derive inner endpoint from pin stem <path> if present
        x2, y2 = x1, y1
        found_stem = False
        for ch in el:
            ch_tag = ch.tag[len(SVG):] if ch.tag.startswith(SVG) else ch.tag
            if ch_tag == "path" and ch.get("display") != "none":
                d = (ch.get("d") or "").strip()
                m_h = re.match(r"M\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*h\s*(-?\d+(?:\.\d+)?)", d)
                m_v = re.match(r"M\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*v\s*(-?\d+(?:\.\d+)?)", d)
                m_l = re.match(r"M\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*[Ll]\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)", d)
                if m_h:
                    x1, y1 = float(m_h.group(1)), float(m_h.group(2))
                    x2, y2 = x1 + float(m_h.group(3)), y1
                    found_stem = True
                    break
                if m_v:
                    x1, y1 = float(m_v.group(1)), float(m_v.group(2))
                    x2, y2 = x1, y1 + float(m_v.group(3))
                    found_stem = True
                    break
                if m_l:
                    x1, y1 = float(m_l.group(1)), float(m_l.group(2))
                    dx, dy = float(m_l.group(3)), float(m_l.group(4))
                    x2, y2 = (x1 + dx, y1 + dy) if "l" in d else (dx, dy)
                    found_stem = True
                    break
        if not found_stem:
            rad = math.radians(rot + 180.0)
            x2 = x1 + math.cos(rad) * 18.0
            y2 = y1 - math.sin(rad) * 18.0
        texts = []
        for t in el.iter(SVG + "text"):
            if t.get("display") == "none":
                continue
            val = "".join(t.itertext()).strip()
            if val:
                texts.append(val)
        if not num and texts:
            num = texts[-1]
        name = ""
        for val in texts:
            if val != num:
                name = val
                break
        pins.append({
            "num": num,
            "name": name,
            "x": round(x1, 3),
            "y": round(y1, 3),
            "x2": round(x2, 3),
            "y2": round(y2, 3),
        })
    return {"viewBox": [round(v, 3) for v in vb], "gridUnit": 10.0, "pins": pins}


@lru_cache(maxsize=32)
def drawings(code):
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    api = f"https://easyeda.com/api/products/{code}/svgs"
    payload = json.loads(catalog.download(api, limit=4_000_000))
    records = payload.get("result")
    symbols = []
    sym_raws = []
    footprint = None
    fp_raw = None
    designator = ""
    if not isinstance(records, list):
        if payload.get("success"):
            return {"symbol": None, "symbols": [], "footprint": None}
        raise RuntimeError("Could not load the EasyEDA drawings.")
    for record in records:
        if not isinstance(record, dict):
            continue
        doc_type = record.get("docType")
        raw_svg = record.get("svg")
        if doc_type in (2, 6):
            image = drawing_image(raw_svg)
            if image:
                symbols.append(image)
                sym_raws.append(raw_svg)
            if not designator:
                designator = _designator_from_svg(raw_svg)
        elif doc_type == 4 and not footprint:
            footprint = drawing_image(raw_svg)
            if isinstance(raw_svg, str):
                fp_raw = raw_svg
                if not designator:
                    designator = _designator_from_svg(raw_svg)
    if len(_RAW_SVG_META) >= 64:
        _RAW_SVG_META.pop(next(iter(_RAW_SVG_META)))
    _RAW_SVG_META[code] = {"fp_raw": fp_raw, "sym_raws": sym_raws, "designator": designator}
    return {"symbol": symbols[0] if symbols else None, "symbols": symbols, "footprint": footprint}


_NON_STANDARD_PASSIVE_RE = re.compile(r"\b(array|network|potentiometer|trimmer|choke|transformer|coupled)\b", re.I)
_NON_POLAR_RE = re.compile(r"\b(non[- ]?polar(?:ized)?|bipolar|bi[- ]polar)\b", re.I)
_POLAR_RE = re.compile(r"electrolytic|tantalum|supercapacitor|electric double layer|(?:^|\W)polarized(?:\W|$)", re.I)


def standard_passive_symbol_svg(part, category, *, resistor_style="iec", passive_span="300", value=""):
    """Render a crisp Altium-style SVG preview matching standardize-passive.cjs."""
    if not category:
        return None
    text = f"{part.get('subcategory', '')} {part.get('description', '')}"
    if _NON_STANDARD_PASSIVE_RE.search(text):
        return None
    if category == "Resistors":
        profile, desig = "resistor", "R?"
    elif category == "Inductors":
        profile, desig = "inductor", "L?"
    elif category == "FerriteBeads":
        profile, desig = "ferrite", "FB?"
    elif category == "Capacitors":
        if _POLAR_RE.search(text) and not _NON_POLAR_RE.search(text):
            profile, desig = "polarized", "C?"
        else:
            profile, desig = "capacitor", "C?"
    else:
        return None

    span = 400 if str(passive_span) == "400" else 300
    style = "ieee" if str(resistor_style).lower() == "ieee" else "iec"
    # Coordinate space: center x=100, y=50; scale 3px per Altium unit (10 mil).
    cx, cy = 100, 50
    s = 3.0
    half_span = 15 if span == 300 else 20
    pin1_x = cx - half_span * s
    pin2_x = cx + half_span * s
    stroke = "#800000"
    pin_stroke = "#000000"
    parts_svg = []

    if profile == "resistor":
        if style == "ieee":
            if span == 300:
                pts = [(-8, 0), (-7, -3), (-4, 3), (-1, -3), (2, 3), (5, -3), (7, 3), (8, 0)]
                bh = 8
            else:
                pts = [(-9, 0), (-7, -4), (-4, 4), (-1, -4), (2, 4), (5, -4), (8, 4), (9, 0)]
                bh = 9
            p_str = " ".join(f"{cx + x * s:.1f},{cy + y * s:.1f}" for x, y in pts)
            parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - bh * s:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
            parts_svg.append(f'<line x1="{cx + bh * s:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
            parts_svg.append(f'<polyline points="{p_str}" fill="none" stroke="{stroke}" stroke-width="2.2" stroke-linejoin="round"/>')
            top_y, bot_y = cy - 22, cy + 26
        else:
            bh = 8 if span == 300 else 10
            ry = 3 if span == 300 else 4
            parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - bh * s:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
            parts_svg.append(f'<line x1="{cx + bh * s:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
            parts_svg.append(f'<rect x="{cx - bh * s:.1f}" y="{cy - ry * s:.1f}" width="{bh * 2 * s:.1f}" height="{ry * 2 * s:.1f}" fill="none" stroke="{stroke}" stroke-width="2.2"/>')
            top_y, bot_y = cy - 22, cy + 26
    elif profile == "ferrite":
        bh = 8 if span == 300 else 10
        ry = 3 if span == 300 else 4
        sx, sy = (5, 6) if span == 300 else (6, 7)
        parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - bh * s:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx + bh * s:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<rect x="{cx - bh * s:.1f}" y="{cy - ry * s:.1f}" width="{bh * 2 * s:.1f}" height="{ry * 2 * s:.1f}" fill="none" stroke="{stroke}" stroke-width="2.2"/>')
        parts_svg.append(f'<line x1="{cx - sx * s:.1f}" y1="{cy + sy * s:.1f}" x2="{cx + sx * s:.1f}" y2="{cy - sy * s:.1f}" stroke="{stroke}" stroke-width="2"/>')
        top_y, bot_y = cy - 26, cy + 30
    elif profile == "capacitor":
        ph = (7 if span == 300 else 8) * s
        gap = 2 * s
        parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - gap:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx + gap:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx - gap:.1f}" y1="{cy - ph:.1f}" x2="{cx - gap:.1f}" y2="{cy + ph:.1f}" stroke="{stroke}" stroke-width="2.2"/>')
        parts_svg.append(f'<line x1="{cx + gap:.1f}" y1="{cy - ph:.1f}" x2="{cx + gap:.1f}" y2="{cy + ph:.1f}" stroke="{stroke}" stroke-width="2.2"/>')
        top_y, bot_y = cy - ph - 8, cy + ph + 16
    elif profile == "polarized":
        ph = (7 if span == 300 else 8) * s
        gap = 2 * s
        parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - gap:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx + gap:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx - gap:.1f}" y1="{cy - ph:.1f}" x2="{cx - gap:.1f}" y2="{cy + ph:.1f}" stroke="{stroke}" stroke-width="2.2"/>')
        parts_svg.append(f'<path d="M {cx + gap + 4:.1f} {cy - ph:.1f} Q {cx + gap - 5:.1f} {cy:.1f} {cx + gap + 4:.1f} {cy + ph:.1f}" fill="none" stroke="{stroke}" stroke-width="2.2"/>')
        px, py = cx - 6 * s, cy - 6 * s
        parts_svg.append(f'<line x1="{px - 5:.1f}" y1="{py:.1f}" x2="{px + 5:.1f}" y2="{py:.1f}" stroke="{stroke}" stroke-width="1.8"/>')
        parts_svg.append(f'<line x1="{px:.1f}" y1="{py - 5:.1f}" x2="{px:.1f}" y2="{py + 5:.1f}" stroke="{stroke}" stroke-width="1.8"/>')
        top_y, bot_y = cy - ph - 8, cy + ph + 16
    else:  # inductor
        r = (2 if span == 300 else 3) * s
        bh = 8 if span == 300 else 12
        parts_svg.append(f'<line x1="{pin1_x:.1f}" y1="{cy}" x2="{cx - bh * s:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        parts_svg.append(f'<line x1="{cx + bh * s:.1f}" y1="{cy}" x2="{pin2_x:.1f}" y2="{cy}" stroke="{pin_stroke}" stroke-width="2"/>')
        d = " ".join(
            f"M {cx - bh * s + i * 2 * r:.1f} {cy:.1f} A {r:.1f} {r:.1f} 0 0 1 {cx - bh * s + (i + 1) * 2 * r:.1f} {cy:.1f}"
            for i in range(4)
        )
        parts_svg.append(f'<path d="{d}" fill="none" stroke="{stroke}" stroke-width="2.2"/>')
        top_y, bot_y = cy - 22, cy + 24

    # Pin hot-end dots
    parts_svg.append(f'<circle cx="{pin1_x:.1f}" cy="{cy}" r="2.2" fill="#444"/>')
    parts_svg.append(f'<circle cx="{pin2_x:.1f}" cy="{cy}" r="2.2" fill="#444"/>')

    def esc(t):
        return str(t or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    val_label = esc(value)
    parts_svg.append(f'<text x="{cx}" y="{top_y:.1f}" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="12" font-weight="600" fill="#000080">{desig}</text>')
    if val_label:
        parts_svg.append(f'<text x="{cx}" y="{bot_y:.1f}" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="11.5" fill="#000080">{val_label}</text>')

    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">'
        + "".join(parts_svg)
        + "</svg>"
    )
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")


def standard_passive_symbol_pins(part, category, *, passive_span="300"):
    text = f"{part.get('subcategory', '')} {part.get('description', '')}"
    span = 400 if str(passive_span) == "400" else 300
    cx, cy, s = 100.0, 50.0, 3.0
    half_span = 15.0 if span == 300 else 20.0
    pin1_x = cx - half_span * s
    pin2_x = cx + half_span * s
    polarized = category == "Capacitors" and _POLAR_RE.search(text) and not _NON_POLAR_RE.search(text)
    return [{
        "viewBox": [0.0, 0.0, 200.0, 100.0],
        "gridUnit": 30.0,
        "pins": [
            {"num": "1", "name": "+" if polarized else "", "x": pin1_x, "y": cy, "x2": cx - 18.0, "y2": cy},
            {"num": "2", "name": "-" if polarized else "", "x": pin2_x, "y": cy, "x2": cx + 18.0, "y2": cy},
        ],
    }]


def symbol_pins(code):
    sym_raws = _svg_meta(code).get("sym_raws") or []
    return [extract_symbol_pins(raw) for raw in sym_raws]


def _svg_meta(code):
    meta = _RAW_SVG_META.get(code)
    if meta is None:
        try:
            drawings(code)
        except Exception:
            return {}
        meta = _RAW_SVG_META.get(code) or {}
    return meta


_STD_PITCHES_MM = (0.35, 0.4, 0.5, 0.635, 0.65, 0.8, 1.0, 1.27, 1.5, 2.0, 2.5, 2.54, 3.5, 3.81, 5.0, 5.08)


def _footprint_metrics(pads, width_mm, height_mm):
    metrics = {
        "width": round(width_mm, 2),
        "height": round(height_mm, 2),
    }
    if len(pads) == 2:
        span = math.hypot(pads[1]["x"] - pads[0]["x"], pads[1]["y"] - pads[0]["y"])
        if span >= 0.2:
            metrics["span"] = round(span, 2)
        return metrics
    if len(pads) < 3:
        return metrics
    dists = []
    for i, a in enumerate(pads):
        best_x = best_y = None
        for j, b in enumerate(pads):
            if i == j:
                continue
            dx = abs(a["x"] - b["x"])
            dy = abs(a["y"] - b["y"])
            if dy < 0.08 and dx >= 0.25 and (best_x is None or dx < best_x):
                best_x = dx
            if dx < 0.08 and dy >= 0.25 and (best_y is None or dy < best_y):
                best_y = dy
        if best_x is not None:
            dists.append(round(best_x, 2))
        if best_y is not None:
            dists.append(round(best_y, 2))
    if dists:
        counts = Counter(dists)
        pitch, _ = max(counts.items(), key=lambda kv: (kv[1], -kv[0]))
        for sp in _STD_PITCHES_MM:
            if abs(pitch - sp) <= 0.02:
                pitch = sp
                break
        metrics["pitch"] = round(pitch, 3)
    return metrics


def render_detailed_footprint(fp):
    """Render an Altium-style high-detail 2D footprint SVG and return (data_uri, interactive_pad_meta)."""
    if not isinstance(fp, dict):
        return None, None
    pads = fp.get("pads") or []
    holes = fp.get("holes") or []
    tracks = fp.get("tracks") or []
    arcs = fp.get("arcs") or []
    body_outline = list(fp.get("bodyOutline") or [])
    if not pads and not tracks and not arcs:
        return None, None

    # If no explicit 3D body polygon exists, derive crisp inner body rect from topSilk tracks/arcs
    if not body_outline:
        sxs, sys_ = [], []
        for t in tracks:
            if t.get("layer") != "topSilk":
                continue
            for px, py in t.get("points") or ():
                if math.isfinite(px) and math.isfinite(py):
                    sxs.append(px)
                    sys_.append(py)
        for a in arcs:
            if a.get("layer") != "topSilk" or (a.get("r") or 0) < 0.35:
                continue
            r = a.get("r") or 0.0
            sxs.extend([a["x"] - r, a["x"] + r])
            sys_.extend([a["y"] - r, a["y"] + r])
        if len(sxs) >= 2 and (max(sxs) - min(sxs)) >= 0.4 and (max(sys_) - min(sys_)) >= 0.4:
            bx0, bx1, by0, by1 = min(sxs), max(sxs), min(sys_), max(sys_)
            body_outline.append([[bx0, by0], [bx1, by0], [bx1, by1], [bx0, by1]])

    min_x = min_y = float("inf")
    max_x = max_y = float("-inf")

    def expand(x, y, pad=0.0):
        nonlocal min_x, max_x, min_y, max_y
        if not (math.isfinite(x) and math.isfinite(y)):
            return
        min_x = min(min_x, x - pad)
        max_x = max(max_x, x + pad)
        min_y = min(min_y, y - pad)
        max_y = max(max_y, y + pad)

    for p in pads:
        r = math.hypot(p.get("w", 0), p.get("h", 0)) / 2.0 + 0.12
        expand(p["x"], p["y"], r)
        for px, py in p.get("points") or ():
            expand(px, py, 0.12)
    for h in holes:
        expand(h["x"], h["y"], h.get("d", 0) / 2.0)
    for t in tracks:
        hw = (t.get("w") or 0.15) / 2.0
        for px, py in t.get("points") or ():
            expand(px, py, hw)
    for a in arcs:
        expand(a["x"], a["y"], (a.get("r") or 0) + (a.get("w") or 0.15) / 2.0)
    for poly in body_outline:
        for px, py in poly:
            expand(px, py, 0.05)

    if not math.isfinite(min_x):
        return None, None

    span_x = max(0.8, max_x - min_x)
    span_y = max(0.8, max_y - min_y)
    max_span = max(span_x, span_y)
    cy_pad = max(0.18, min(0.6, max_span * 0.045))
    cy_min_x, cy_max_x = min_x - cy_pad, max_x + cy_pad
    cy_min_y, cy_max_y = min_y - cy_pad, max_y + cy_pad
    margin = max(0.45, max_span * 0.14)
    vb_x = cy_min_x - margin
    vb_y = -(cy_max_y + margin)
    vb_w = (cy_max_x - cy_min_x) + margin * 2.0
    vb_h = (cy_max_y - cy_min_y) + margin * 2.0

    # Flip Y to SVG Y-down: sy = -y
    mask_exp = max(0.04, min(0.12, max_span * 0.015))
    hatch_step = max(0.18, min(0.65, max_span * 0.045))
    hatch_sw = max(0.025, min(0.09, max_span * 0.007))
    cy_sw = max(0.04, min(0.14, max_span * 0.011))
    body_sw = max(0.05, min(0.18, max_span * 0.016))

    def pad_elem(p, expand_mm, fill):
        cx, cy = p["x"], -p["y"]
        w = max(0.04, (p.get("w") or 0) + expand_mm * 2.0)
        h = max(0.04, (p.get("h") or 0) + expand_mm * 2.0)
        rot = -(p.get("rot") or 0.0)
        tf = f' transform="rotate({rot:.2f} {cx:.4f} {cy:.4f})"' if abs(rot) > 0.01 else ""
        shape = p.get("shape", "rect")
        if shape == "polygon" and p.get("points"):
            pts = " ".join(f"{px:.4f},{-py:.4f}" for px, py in p["points"])
            if expand_mm > 0:
                return f'<polygon points="{pts}" fill="{fill}" stroke="{fill}" stroke-width="{expand_mm * 2:.4f}" stroke-linejoin="round"/>'
            return f'<polygon points="{pts}" fill="{fill}"/>'
        if shape == "ellipse":
            return f'<ellipse cx="{cx:.4f}" cy="{cy:.4f}" rx="{w / 2:.4f}" ry="{h / 2:.4f}" fill="{fill}"{tf}/>'
        rx = min(w, h) / 2.0 if shape == "oval" else (min(w, h) * 0.16 if expand_mm > 0 else min(w, h) * 0.08)
        return f'<rect x="{cx - w / 2:.4f}" y="{cy - h / 2:.4f}" width="{w:.4f}" height="{h:.4f}" rx="{rx:.4f}" ry="{rx:.4f}" fill="{fill}"{tf}/>'

    elems = [
        f'<defs>'
        f'<pattern id="bodyHatch" width="{hatch_step:.4f}" height="{hatch_step:.4f}" patternUnits="userSpaceOnUse">'
        f'<path d="M 0 0 L {hatch_step:.4f} {hatch_step:.4f} M {hatch_step:.4f} 0 L 0 {hatch_step:.4f}" stroke="#ff00ff" stroke-width="{hatch_sw:.4f}" opacity="0.46"/>'
        f'</pattern>'
        f'</defs>',
        f'<rect x="{vb_x:.4f}" y="{vb_y:.4f}" width="{vb_w:.4f}" height="{vb_h:.4f}" fill="#050607"/>',
    ]

    # 1. Green Courtyard outline (Altium Mechanical 15 style)
    elems.append(
        f'<rect x="{cy_min_x:.4f}" y="{-cy_max_y:.4f}" width="{cy_max_x - cy_min_x:.4f}" height="{cy_max_y - cy_min_y:.4f}" '
        f'fill="none" stroke="#00b42a" stroke-width="{cy_sw:.4f}"/>'
    )

    # 2. Purple Soldermask expansion halos around pads
    for p in pads:
        elems.append(pad_elem(p, mask_exp, "#7c148f"))

    # 3. Copper pads (Top Red / Bottom Blue / Multi Gold)
    for p in pads:
        layer = p.get("layer", "top")
        color = "#d9b43b" if layer == "multi" else ("#2e7dff" if layer == "bottom" else "#ff2020")
        elems.append(pad_elem(p, 0.0, color))

    # 4. Drill holes & NPTH mounting holes
    for p in pads:
        hole = p.get("hole") or 0.0
        if hole > 0.05:
            slot = p.get("slot") or 0.0
            cx, cy = p["x"], -p["y"]
            if slot > hole + 0.02:
                rot = -(p.get("rot") or 0.0)
                hw = slot if (p.get("w") or 0) >= (p.get("h") or 0) else hole
                hh = hole if (p.get("w") or 0) >= (p.get("h") or 0) else slot
                r = min(hw, hh) / 2.0
                tf = f' transform="rotate({rot:.2f} {cx:.4f} {cy:.4f})"' if abs(rot) > 0.01 else ""
                elems.append(f'<rect x="{cx - hw / 2:.4f}" y="{cy - hh / 2:.4f}" width="{hw:.4f}" height="{hh:.4f}" rx="{r:.4f}" ry="{r:.4f}" fill="#050607"{tf}/>')
            else:
                elems.append(f'<circle cx="{cx:.4f}" cy="{cy:.4f}" r="{hole / 2:.4f}" fill="#050607"/>')
    for h in holes:
        elems.append(f'<circle cx="{h["x"]:.4f}" cy="{-h["y"]:.4f}" r="{h["d"] / 2:.4f}" fill="#050607" stroke="#9aa7b4" stroke-width="{cy_sw:.4f}"/>')

    # 5. Yellow Top Overlay Silkscreen
    for t in tracks:
        pts = t.get("points") or []
        if len(pts) < 2:
            continue
        p_str = " ".join(f"{px:.4f},{-py:.4f}" for px, py in pts)
        w = max(0.06, t.get("w") or 0.14)
        color = "#4ea8ff" if t.get("layer") == "bottomSilk" else "#f5e814"
        elems.append(f'<polyline points="{p_str}" fill="none" stroke="{color}" stroke-width="{w:.4f}" stroke-linecap="round" stroke-linejoin="round"/>')
    for a in arcs:
        r = a.get("r") or 0.0
        if r <= 0.01:
            continue
        w = max(0.06, a.get("w") or 0.14)
        color = "#4ea8ff" if a.get("layer") == "bottomSilk" else "#f5e814"
        elems.append(f'<circle cx="{a["x"]:.4f}" cy="{-a["y"]:.4f}" r="{r:.4f}" fill="none" stroke="{color}" stroke-width="{w:.4f}"/>')

    # 6. Magenta 3D Body crosshatch overlay (Altium Mechanical 13 / 3D Body style)
    if body_outline:
        for poly in body_outline[:2]:
            step = max(1, len(poly) // 80)
            sampled = poly[::step]
            pts = " ".join(f"{px:.4f},{-py:.4f}" for px, py in sampled)
            elems.append(f'<polygon points="{pts}" fill="url(#bodyHatch)" stroke="#ff00ff" stroke-width="{body_sw:.4f}" stroke-linejoin="round" opacity="0.88"/>')

    # 7. Crisp pad pin numbers centered on each pad
    def esc_xml(text):
        return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    for p in pads:
        label = str(p.get("num") or "").strip()
        if not label:
            continue
        if p.get("shape") == "polygon" and p.get("points"):
            xs = [pt[0] for pt in p["points"]]
            ys = [pt[1] for pt in p["points"]]
            cx = (min(xs) + max(xs)) / 2.0
            cy = -(min(ys) + max(ys)) / 2.0
            bw = max(0.2, max(xs) - min(xs))
            bh = max(0.2, max(ys) - min(ys))
        else:
            cx, cy = p["x"], -p["y"]
            rot_mod = abs(p.get("rot") or 0.0) % 180.0
            swapped = 45.0 <= rot_mod <= 135.0
            bw = max(0.2, (p.get("h") if swapped else p.get("w")) or 0.2)
            bh = max(0.2, (p.get("w") if swapped else p.get("h")) or 0.2)
        rotate_text = len(label) >= 2 and bh > bw * 1.65
        text_w = bh if rotate_text else bw
        text_h = bw if rotate_text else bh
        fs = min(text_h * 0.62, text_w * 0.84 / max(1.0, len(label) * 0.62), max_span * 0.11)
        fs = max(0.14, fs)
        tf = f' transform="rotate(-90 {cx:.4f} {cy:.4f})"' if rotate_text else ""
        elems.append(
            f'<text x="{cx:.4f}" y="{cy:.4f}" text-anchor="middle" dominant-baseline="central" '
            f'font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="{fs:.4f}" '
            f'fill="#ffffff" stroke="#050607" stroke-width="{fs * 0.18:.4f}" paint-order="stroke"{tf}>'
            f'{esc_xml(label)}</text>'
        )

    # 8. Pin 1 magenta marker dot (when pad '1' exists and > 2 pads)
    if len(pads) >= 3:
        p1 = next((p for p in pads if str(p.get("num", "")).upper() in ("1", "A1")), None)
        if p1:
            dot_r = max(0.12, min(0.45, max_span * 0.04))
            dx = -1.0 if p1["x"] <= (min_x + max_x) / 2.0 else 1.0
            mx = (cy_min_x - dot_r * 1.6) if dx < 0 else (cy_max_x + dot_r * 1.6)
            my = -p1["y"]
            elems.append(f'<circle cx="{mx:.4f}" cy="{my:.4f}" r="{dot_r:.4f}" fill="#ff00ff"/>')

    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb_x:.4f} {vb_y:.4f} {vb_w:.4f} {vb_h:.4f}">'
        + "".join(elems)
        + "</svg>"
    )
    pad_meta_list = []
    for p in pads:
        if p.get("shape") == "polygon" and p.get("points"):
            xs = [pt[0] for pt in p["points"]]
            ys = [pt[1] for pt in p["points"]]
            px, py = (min(xs) + max(xs)) / 2.0, -(min(ys) + max(ys)) / 2.0
            pw, ph = max(0.2, max(xs) - min(xs)), max(0.2, max(ys) - min(ys))
            rot_svg = 0.0
        else:
            px, py = p["x"], -p["y"]
            pw, ph = max(0.2, p.get("w") or 0.2), max(0.2, p.get("h") or 0.2)
            rot_svg = -(p.get("rot") or 0.0)
        pad_meta_list.append({
            "num": str(p.get("num") or "").strip(),
            "x": round(px, 4),
            "y": round(py, 4),
            "w": round(pw, 4),
            "h": round(ph, 4),
            "rot": round(rot_svg, 2),
        })
    pad_meta = {
        "viewBox": [round(vb_x, 4), round(vb_y, 4), round(vb_w, 4), round(vb_h, 4)],
        "pads": pad_meta_list,
        "holes": [{"x": round(h["x"], 4), "y": round(-h["y"], 4), "d": round(h["d"], 4)} for h in holes],
        "metrics": _footprint_metrics(pad_meta_list, max_x - min_x, max_y - min_y),
    }
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii"), pad_meta


def render_detailed_footprint_svg(fp):
    uri, _ = render_detailed_footprint(fp)
    return uri


def detailed_footprint_data(code):
    meta = _svg_meta(code)
    fp_raw = meta.get("fp_raw")
    if not fp_raw:
        return None, None
    return render_detailed_footprint(extract_footprint_from_svg(fp_raw))


def detailed_footprint_svg(code):
    uri, _ = detailed_footprint_data(code)
    return uri


def easyeda_designator(code):
    return _svg_meta(code).get("designator") or ""


def _post_form_json(url, fields, limit=4_000_000):
    body = urlencode(fields).encode("utf-8")
    headers = {
        "User-Agent": "LCSC-Workbench/0.1",
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    with urlopen(Request(url, data=body, headers=headers), timeout=12) as response:
        raw = response.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Remote response exceeded size limit.")
    return json.loads(raw)


def _parse_pro_transform(raw_tf):
    nums = [float(v) for v in _NUM_RE.findall(str(raw_tf or ""))]
    if len(nums) < 9:
        return [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]
    # EasyEDA Pro 3D Model Transform: sizeX, sizeY, sizeZ, rotZ, rotX, rotY, tx, ty, tz (lengths in mils)
    rotation = [round(nums[4], 3), round(nums[5], 3), round(nums[3], 3)]
    translation = [
        round(nums[6] * MIL_MM, 4),
        round(nums[7] * MIL_MM, 4),
        round(nums[8] * MIL_MM, 4),
    ]
    return rotation, translation


@lru_cache(maxsize=24)
def easyeda_model(code):
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    search = _post_form_json(PRO_PRODUCT_SEARCH_API, {"codes": code})
    products = (search.get("result") or {}).get("productList") or []
    match = next(
        (item for item in products if str(item.get("number") or "").upper() == code.upper()),
        products[0] if products else None,
    )
    if not isinstance(match, dict):
        return None
    device = match.get("device_info") or {}
    attrs = device.get("attributes") or {}
    fp_info = device.get("footprint_info") or {}
    model_3d = fp_info.get("model_3d") if isinstance(fp_info.get("model_3d"), dict) else {}

    comp_uuid = str(attrs.get("3D Model") or model_3d.get("uri") or "").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", comp_uuid, re.I):
        return None

    model_id = comp_uuid
    try:
        comp_resp = _post_form_json(PRO_COMPONENTS_BY_IDS_API, {"uuids[]": comp_uuid})
        records = comp_resp.get("result") or []
        if records and isinstance(records[0], dict):
            ds = records[0].get("dataStr")
            if isinstance(ds, str):
                ds = json.loads(ds)
            if isinstance(ds, dict) and re.fullmatch(r"[a-f0-9]{32}", str(ds.get("model") or ""), re.I):
                model_id = ds["model"]
    except Exception:
        pass

    raw = None
    fmt = None
    for candidate_fmt, url, validator in (
        ("obj", f"https://modules.easyeda.com/3dmodel/{model_id}", lambda b: bool(re.search(rb"(?m)^v[ \t]+", b))),
        ("step", f"https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/{model_id}", lambda b: b"ISO-10303-21" in b[:256]),
    ):
        try:
            blob = catalog.download(url, limit=8_000_000)
        except HTTPError as error:
            if error.code == 404:
                continue
            raise
        if validator(blob):
            raw = blob
            fmt = candidate_fmt
            break
    if not raw or not fmt:
        return None

    tf_str = attrs.get("3D Model Transform") or model_3d.get("transform") or ""
    rotation, translation = _parse_pro_transform(tf_str)
    footprint = None
    fp_raw = _svg_meta(code).get("fp_raw")
    if fp_raw:
        footprint = extract_footprint_from_svg(fp_raw)

    model_entry = {
        "format": fmt,
        "data": base64.b64encode(raw).decode("ascii"),
        "rotation": rotation,
        "translation": translation,
    }
    if fmt == "obj":
        model_entry["normalize"] = True
    payload_out = {"source": "EasyEDA", "models": [model_entry]}
    if footprint:
        payload_out["footprint"] = footprint
    return payload_out
