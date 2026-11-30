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
MAX_DRAWING_BYTES = 768_000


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
    return "data:image/svg+xml;base64," + base64.b64encode(raw).decode("ascii")


@lru_cache(maxsize=16)
def drawings(code):
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    api = f"https://easyeda.com/api/products/{code}/svgs"
    payload = json.loads(catalog.download(api, limit=4_000_000))
    records = payload.get("result")
    result = {"symbol": None, "footprint": None}
    if not isinstance(records, list):
        if payload.get("success"):
            return result
        raise RuntimeError("Could not load the EasyEDA drawings.")
    for record in records:
        if not isinstance(record, dict):
            continue
        key = {2: "symbol", 4: "footprint"}.get(record.get("docType"))
        if key and not result[key]:
            result[key] = drawing_image(record.get("svg"))
    return result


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
    for shape in data.get("shape", []):
        if not isinstance(shape, str) or not shape.startswith("SVGNODE~"):
            continue
        try:
            attributes = json.JSONDecoder().raw_decode(shape[8:].lstrip())[0].get("attrs", {})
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
        if not re.search(rb"(?m)^v[ \\t]+", raw):
            continue
        return {"source": "EasyEDA", "models": [{"format": "obj", "data": base64.b64encode(raw).decode("ascii")}]}
    return None
