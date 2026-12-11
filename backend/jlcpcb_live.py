"""Pure live JLCPCB catalog search, facets, lookup, and lightweight part cache."""

import concurrent.futures
import json
import os
import re
import threading
import time
from collections import Counter, OrderedDict
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import catalog

SEARCH_API = "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2"
PRO_SEARCH_API = "https://pro.easyeda.com/api/v2/eda/product/search"
_PRO_SKIP_ATTRS = {
    "Supplier", "Supplier Part", "Manufacturer", "Manufacturer Part", "Supplier Footprint",
    "JLCPCB Part Class", "Datasheet", "Add into BOM", "Convert to PCB", "Symbol",
    "Designator", "Footprint", "3D Model", "3D Model Title", "3D Model Transform",
    "Name", "LCSC Part Name",
}
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LCSC-Workbench/1.0",
}
SEARCH_CACHE_TTL = 45.0
SEARCH_CACHE_MAX = 96
ATTR_CACHE_TTL = 600.0
ATTR_CACHE_MAX = 256
PART_CACHE_MAX = 4000
PERSIST_CACHE_MAX = 600

_LOCK = threading.Lock()
_SEARCH_CACHE: OrderedDict[str, tuple[float, tuple[int, int, list[dict]]]] = OrderedDict()
_IN_FLIGHT: dict[str, threading.Event] = {}
_ATTR_CACHE: OrderedDict[tuple[str, str, bool], tuple[float, dict]] = OrderedDict()
_FACET_CACHE: OrderedDict[str, tuple[float, list[dict]]] = OrderedDict()
_PART_CACHE: OrderedDict[str, dict] = OrderedDict()

# Concise UI labels for verbose JLCPCB attribute names (keys stay exact for JLCPCB API).
_ATTR_LABELS = {
    "Power(Watts)": "Power",
    "Voltage-Supply(Max)": "Max Voltage",
    "Voltage - Supply": "Supply Voltage",
    "Voltage - Input": "Input Voltage",
    "Voltage - Input (Max)": "Max Vin",
    "Voltage - Input (Min)": "Min Vin",
    "Voltage - Output": "Output Voltage",
    "Voltage - Output (Min/Fixed)": "Output Voltage",
    "Voltage - Rated": "Voltage",
    "Voltage Rating": "Voltage",
    "Drain to Source Voltage": "Vds",
    "Drain-Source Voltage (Vdss)": "Vds",
    "Current - Continuous Drain(Id)": "Id",
    "Current - Continuous Drain (Id) @ 25°C": "Id",
    "Current - Output": "Output Current",
    "Current - Average Rectified (Io)": "Current (Io)",
    "Current - Rating": "Current",
    "Current Rating": "Current",
    "Current - Saturation (Isat)": "Isat",
    "DC Resistance (DCR)": "DCR",
    "Temperature Coefficient": "Temp Coeff",
    "Voltage - Reverse Standoff (Typ)": "Standoff V",
    "Voltage - Breakdown (Min)": "Breakdown V",
    "Voltage - Clamping (Max) @ Ipp": "Clamping V",
    "Voltage - Forward (Vf) (Max) @ If": "Vf",
    "Forward Voltage (Vf)": "Vf",
    "Forward Voltage": "Vf",
    "Number of Contacts": "Contacts",
    "Number of Positions": "Positions",
    "Number of Channels": "Channels",
    "Number of Outputs": "Outputs",
    "Number of Circuits": "Circuits",
    "Number of Pins": "Pins",
    "Number of Ports": "Ports",
    "Number of Rows": "Rows",
    "Number of I/O": "I/O Pins",
    "Connector Type": "Connector",
    "Mounting Type": "Mounting",
    "Pd - Power Dissipation": "Power (Pd)",
    "Gate Threshold Voltage (Vgs(th))": "Vgs(th)",
    "Gate Charge(Qg)": "Qg",
    "Frequency Tolerance": "Freq Tol",
    "Load Capacitance": "Load Cap",
    "Program Memory Size": "Flash",
    "Impedance @ Frequency": "Impedance",
    "Switching Frequency": "Switch Freq",
    "Output Configuration": "Polarity",
    "Emitted Color": "Color",
}

# Engineering priority order (lower index = surfaced earlier as a quick filter).
_ATTR_PRIORITY = [
    # Primary values
    "Resistance", "Capacitance", "Inductance", "Impedance @ Frequency", "Frequency",
    # Semiconductor / Power core specs
    "Type", "Channel Type", "FET Feature", "Topology", "Connector Type", "Contact Form",
    "Output Voltage", "Voltage - Output", "Voltage - Output (Min/Fixed)",
    "Output Current", "Current - Output", "Output Type", "Output Configuration",
    "Drain to Source Voltage", "Drain-Source Voltage (Vdss)",
    "Current - Continuous Drain(Id)", "Current - Continuous Drain (Id) @ 25°C",
    "RDS(on)", "Gate Threshold Voltage (Vgs(th))",
    "Voltage Rating", "Voltage - Rated", "Voltage - Reverse Standoff (Typ)",
    "Voltage - Breakdown (Min)", "Breakdown Voltage", "Zener Voltage",
    "Forward Voltage (Vf)", "Forward Voltage", "Voltage - Forward (Vf) (Max) @ If",
    "Current Rating", "Current - Rating", "Current - Average Rectified (Io)",
    "Current - Saturation (Isat)", "Holding Current (Ih)", "Current - Hold (Ih) (Max)",
    "Tolerance", "Temperature Coefficient", "Dielectric", "Power(Watts)", "Pd - Power Dissipation",
    "DC Resistance (DCR)", "Voltage-Supply(Max)", "Voltage - Supply", "Voltage - Input",
    "Voltage - Input (Max)", "Operating Voltage", "Coil Voltage",
    # Logic / MCU / Crystal / Interface
    "Core Processor", "CPU Core", "Architecture", "Program Memory Size", "FLASH", "RAM",
    "Memory Size", "Interface", "Protocol", "Protocol Standard", "Data Rate",
    "Number of Channels", "Number of Outputs", "Number of Circuits",
    "Load Capacitance", "Frequency Tolerance", "Switching Frequency", "Gain Bandwidth Product",
    # Connectors / Opto / Electromechanical
    "Number of Contacts", "Number of Positions", "Pitch", "Gender", "Mounting Type",
    "Number of Pins", "Number of Rows", "Number of Ports", "Number of I/O",
    "Color", "Emitted Color", "Wavelength", "Luminous Intensity", "Forward Current",
    "Isolation Voltage", "Current Transfer Ratio (CTR)", "Actuator Type", "Switch Function",
    "Output", "Sensor Type", "Sensing Range", "Resolution (Bits)", "Sampling Rate",
]
_PRIORITY_MAP = {name.casefold(): idx for idx, name in enumerate(_ATTR_PRIORITY)}

_LOW_PRIORITY_ATTRS = {
    "operating temperature", "operating temp", "storage temperature",
    "moisture sensitivity level", "msl", "rohs", "packaging", "package / case",
    "supplier device package", "weight", "length", "width", "height", "thickness",
    "height - seated (max)", "size / dimension", "qualification", "grade",
    "lead free status", "reach status", "series", "base product number",
    "input capacitance(ciss)", "reverse transfer capacitance (crss@vds)",
    "gate charge(qg)", "esr (equivalent series resistance)",
}


class SearchCancelled(Exception):
    """Raised when a superseded live JLCPCB search is cancelled."""


def _post_json(url, payload, *, timeout=15, limit=8_000_000):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = Request(url, data=body, headers=HEADERS)
    with urlopen(req, timeout=timeout) as response:
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("The live JLCPCB response exceeded the expected size.")
        return json.loads(raw)


def _remember_part(part):
    code = part.get("code")
    if not code:
        return
    with _LOCK:
        _PART_CACHE[code] = part
        _PART_CACHE.move_to_end(code)
        while len(_PART_CACHE) > PART_CACHE_MAX:
            _PART_CACHE.popitem(last=False)


def cached_part(code):
    with _LOCK:
        hit = _PART_CACHE.get(str(code or "").upper())
        return dict(hit) if hit is not None else None


def cached_datasheet(code):
    part = cached_part(code)
    return catalog.datasheet_url(part.get("datasheet", "")) if part else ""


def clear_cache():
    with _LOCK:
        _SEARCH_CACHE.clear()
        _ATTR_CACHE.clear()
        _FACET_CACHE.clear()


def clear_all_caches():
    with _LOCK:
        _SEARCH_CACHE.clear()
        _ATTR_CACHE.clear()
        _FACET_CACHE.clear()
        _PART_CACHE.clear()


def load_disk_cache(cache_path):
    path = Path(cache_path)
    if not path.is_file():
        return
    try:
        items = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if not isinstance(items, dict):
        return
    for code, part in items.items():
        if isinstance(part, dict) and catalog.CODE.fullmatch(str(code)):
            _remember_part(part)


def save_disk_cache(cache_path, codes=None):
    path = Path(cache_path)
    try:
        existing = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
        if not isinstance(existing, dict):
            existing = {}
    except (OSError, ValueError):
        existing = {}
    with _LOCK:
        targets = codes if codes is not None else list(_PART_CACHE.keys())[-PERSIST_CACHE_MAX:]
        for raw_code in targets:
            code = str(raw_code or "").upper()
            if code in _PART_CACHE:
                existing[code] = _PART_CACHE[code]
    if len(existing) > PERSIST_CACHE_MAX:
        keys = list(existing.keys())[-PERSIST_CACHE_MAX:]
        existing = {k: existing[k] for k in keys}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(f".tmp-{os.getpid()}")
        temp.write_text(json.dumps(existing, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, path)
    except OSError:
        pass


def _parse_specs(raw_attributes):
    specs = {}
    if not isinstance(raw_attributes, list):
        return specs
    for entry in raw_attributes:
        if not isinstance(entry, dict):
            continue
        key = str(entry.get("attribute_name_en") or "").strip()
        val = str(entry.get("attribute_value_name") or "").strip()
        if key and val and val != "-":
            specs[key] = val
    return specs


def _parse_unit_price(item):
    initial = item.get("initialPrice")
    try:
        if initial is not None and float(initial) > 0:
            return float(initial)
    except (TypeError, ValueError):
        pass
    prices = item.get("componentPrices") or []
    tiers = []
    for row in prices:
        if not isinstance(row, dict):
            continue
        try:
            qty = float(row.get("startNumber") or 0)
            price = float(row.get("productPrice") or row.get("price") or 0)
        except (TypeError, ValueError):
            continue
        if price > 0:
            tiers.append((qty, price))
    if not tiers:
        return None
    tiers.sort(key=lambda pair: pair[0])
    return tiers[0][1]


def _parse_item(item):
    code = str(item.get("componentCode") or "").upper()
    # JLCPCB returns parent category in secondSortName and subcategory in firstSortName.
    raw_parent = str(item.get("secondSortName") or "").strip()
    raw_sub = str(item.get("firstSortName") or "").strip()
    family = catalog.FAMILY_ALIASES.get(raw_parent, raw_parent)
    if raw_sub in catalog.SUBCATEGORY_OVERRIDES:
        family, raw_sub = catalog.SUBCATEGORY_OVERRIDES[raw_sub]

    lib_type = str(item.get("componentLibraryType") or "").lower()
    if lib_type in ("base", "basic"):
        part_class = "Basic"
    elif item.get("preferredComponentFlag") is True:
        part_class = "Preferred"
    else:
        part_class = "Extended"

    specs = _parse_specs(item.get("attributes"))
    value_key = catalog.VALUES.get(family)
    display_value = str(specs.get(value_key, "")) if value_key else ""
    display_tolerance = str(specs.get("Tolerance", ""))

    image = str(item.get("minImage") or "").strip()
    if image.startswith("http"):
        image = ""

    part = {
        "code": code,
        "family": family,
        "subcategory": raw_sub,
        "mpn": str(item.get("componentModelEn") or "").strip(),
        "maker": str(item.get("componentBrandEn") or "").strip(),
        "package": str(item.get("componentSpecificationEn") or "").strip(),
        "part_class": part_class,
        "display_value": display_value,
        "display_tolerance": display_tolerance,
        "stock": int(item.get("stockCount") or 0),
        "unit_price": _parse_unit_price(item),
        "description": str(item.get("describe") or "").strip(),
        "specs": specs,
        "image": image,
        "datasheet": catalog.datasheet_url(item.get("dataManualUrl") or ""),
    }
    _remember_part(part)
    return part


def has_wildcard(query):
    return "*" in str(query or "")


def _compile_wildcard(token):
    clean = re.sub(r"\*+", "*", str(token or "").strip())
    if not clean or clean == "*":
        return None, True
    parts = [re.escape(part) for part in clean.split("*")]
    pattern = re.compile("^" + ".*".join(parts) + "$", re.IGNORECASE)
    both_wild = clean.startswith("*") and clean.endswith("*")
    return pattern, both_wild


def matches_query(part, query):
    tokens = str(query or "").split()
    if not tokens:
        return True
    specs = part.get("specs") or {}
    spec_vals = [str(v).strip() for v in specs.values() if v] if isinstance(specs, dict) else []
    spec_text = " ".join(f"{k} {v}" for k, v in specs.items()) if isinstance(specs, dict) else ""
    code_fields = [
        str(part.get(field) or "").strip()
        for field in ("mpn", "code")
        if part.get(field)
    ]
    extra_fields = [
        str(part.get(field) or "").strip()
        for field in ("package", "maker", "display_value", "subcategory")
        if part.get(field)
    ]
    desc = str(part.get("description") or "").strip()
    folded_all = (" ".join(code_fields + extra_fields) + " " + desc + " " + spec_text).casefold()

    for token in tokens:
        if "*" not in token:
            if token.casefold() not in folded_all:
                return False
            continue
        pattern, both_wild = _compile_wildcard(token)
        if pattern is None:
            continue
        if any(pattern.fullmatch(val) for val in code_fields):
            continue
        if both_wild:
            if any(pattern.fullmatch(val) for val in extra_fields):
                continue
            if any(pattern.fullmatch(val) for val in spec_vals):
                continue
            if desc and pattern.fullmatch(desc):
                continue
        return False
    return True


def _build_payload(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                   selected=None, basic_only=False, in_stock_only=True, page_size=catalog.PAGE_SIZE):
    sort_key, reverse = sort
    sort_mode = (
        "PRICE_SORT" if sort_key == "unit_price"
        else ("MODEL_SORT" if sort_key == "mpn" else "STOCK_SORT")
    )
    payload = {
        "currentPage": page + 1,
        "pageSize": page_size,
        "searchSource": "search",
        "stockFlag": bool(in_stock_only),
        "sortMode": sort_mode,
        "sortASC": "DESC" if reverse else "ASC",
    }
    if query:
        payload["keyword"] = query
    if family:
        payload["firstSortName"] = catalog.FAMILY_LABELS.get(family, family)
    if subgroup:
        payload["secondSortName"] = subgroup

    chosen = selected or {}
    if basic_only:
        payload["componentLibraryType"] = "base"
    else:
        classes = chosen.get("part_class") or ()
        if len(classes) == 1:
            cls = classes[0]
            if cls == "Basic":
                payload["componentLibraryType"] = "base"
            elif cls == "Preferred":
                payload["preferredComponentFlag"] = True
            elif cls == "Extended":
                payload["componentLibraryType"] = "expand"
    if chosen.get("package"):
        payload["componentSpecificationList"] = list(chosen["package"])
    if chosen.get("maker"):
        payload["componentBrandList"] = list(chosen["maker"])
    attr_filters = [
        {key: list(vals)}
        for key, vals in chosen.items()
        if key not in ("package", "maker", "part_class") and vals
    ]
    if attr_filters:
        payload["componentAttributeList"] = attr_filters
    return payload


def _cache_key(payload):
    return json.dumps(payload, sort_keys=True, ensure_ascii=False)


def _sort_value(row, sort_key):
    if sort_key == "stock":
        return int(row.get("stock") or 0)
    if sort_key == "mpn":
        return str(row.get("mpn") or row.get("code") or "").casefold()
    price = row.get("unit_price")
    return float(price) if isinstance(price, (int, float)) and price > 0 else 1e18


def _sort_rows_local(rows, sort):
    sort_key, reverse = sort
    if sort_key == "mpn":
        rows.sort(
            key=lambda r: (str(r.get("mpn") or r.get("code") or "").casefold(), str(r.get("code") or "")),
            reverse=reverse,
        )
    elif sort_key == "unit_price":
        rows.sort(
            key=lambda r: float(r["unit_price"]) if isinstance(r.get("unit_price"), (int, float)) and r["unit_price"] > 0 else 1e18,
            reverse=reverse,
        )
    else:
        rows.sort(key=lambda r: int(r.get("stock") or 0), reverse=reverse)


def _pick_upstream_keyword(query, *, family="", subgroup="", selected=None,
                           basic_only=False, in_stock_only=True):
    chunks = []
    seen = set()
    has_scope = bool(family or subgroup or (selected and any(selected.values())))
    for token in str(query or "").split():
        is_wild = "*" in token
        if is_wild and has_scope and re.fullmatch(r"C\d+\*", token, re.I):
            continue
        for seg in token.split("*"):
            seg = seg.strip()
            if not seg:
                continue
            low = seg.casefold()
            if low not in seen:
                seen.add(low)
                chunks.append(seg)
    if not chunks:
        return ""
    if len(chunks) == 1:
        return chunks[0]
    # Pick the chunk that yields the smallest non-zero candidate pool on JLCPCB (probed in parallel).
    candidates = sorted(chunks, key=len, reverse=True)[:3]

    def probe(term):
        try:
            _, tot, _ = _search_page(
                page=0, sort=("stock", True), query=term, family=family,
                subgroup=subgroup, selected=selected, basic_only=basic_only,
                in_stock_only=in_stock_only, page_size=1,
            )
            return term, int(tot)
        except Exception:
            return term, 10**9

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(candidates)) as pool:
        results = list(pool.map(probe, candidates))
    non_zero = [(term, tot) for term, tot in results if tot > 0]
    if non_zero:
        non_zero.sort(key=lambda pair: pair[1])
        return non_zero[0][0]
    return candidates[0]


def _post_form_json(url, fields, *, timeout=15, limit=20_000_000):
    body = urlencode(fields).encode("utf-8")
    req = Request(
        url,
        data=body,
        headers={
            "User-Agent": "LCSC-Workbench/0.1",
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        },
    )
    with urlopen(req, timeout=timeout) as response:
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("The remote response exceeded the expected size.")
        return json.loads(raw)


def _parse_pro_item(item):
    code = str(item.get("number") or "").strip().upper()
    device = item.get("device_info") if isinstance(item.get("device_info"), dict) else {}
    attrs = device.get("attributes") if isinstance(device.get("attributes"), dict) else {}
    tags = device.get("tags") if isinstance(device.get("tags"), dict) else {}
    raw_parent = str(((tags.get("parent_tag") or {}).get("name") if isinstance(tags.get("parent_tag"), dict) else "") or "").strip()
    raw_sub = str(((tags.get("child_tag") or {}).get("name") if isinstance(tags.get("child_tag"), dict) else "") or "").strip()
    if raw_sub in catalog.SUBCATEGORY_OVERRIDES:
        family, raw_sub = catalog.SUBCATEGORY_OVERRIDES[raw_sub]
    else:
        family = catalog.FAMILY_ALIASES.get(raw_parent, raw_parent) or "Others"

    specs = {}
    for k, v in attrs.items():
        ks = str(k or "").strip()
        vs = str(v or "").strip()
        if ks and vs and vs != "-" and ks not in _PRO_SKIP_ATTRS:
            specs[ks] = vs

    cls_raw = str(item.get("JLCPCB Part Class") or attrs.get("JLCPCB Part Class") or "").strip().lower()
    part_class = "Basic" if "basic" in cls_raw else ("Preferred" if "preferred" in cls_raw else "Extended")

    value_key = catalog.VALUES.get(family)
    display_value = specs.get(value_key, "") if value_key else ""
    display_tolerance = specs.get("Tolerance", "") if value_key else ""

    unit_price = None
    prices = item.get("price") or []
    if isinstance(prices, list) and prices:
        tiers = []
        for row in prices:
            if isinstance(row, list) and len(row) >= 2:
                try:
                    qty = float(row[0])
                    pr = float(row[1])
                    if pr > 0:
                        tiers.append((qty, pr))
                except (TypeError, ValueError):
                    pass
        if tiers:
            tiers.sort(key=lambda pair: pair[0])
            unit_price = tiers[0][1]
    if unit_price is None:
        plist = item.get("priceList") or []
        if isinstance(plist, list) and plist and isinstance(plist[0], dict):
            try:
                pr = float(plist[0].get("price") or 0)
                if pr > 0:
                    unit_price = pr
            except (TypeError, ValueError):
                pass

    image = ""
    imgs = item.get("image") or []
    if isinstance(imgs, list):
        for img in imgs:
            if isinstance(img, dict):
                cand = img.get("900x900") or img.get("224x224") or img.get("96x96") or ""
                if cand:
                    image = str(cand)
                    break

    raw_stock = item.get("stockNumber")
    if raw_stock is None:
        raw_stock = item.get("stock")
    try:
        stock = int(raw_stock or 0)
    except (TypeError, ValueError):
        stock = 0

    part = {
        "code": code,
        "family": family,
        "subcategory": raw_sub,
        "mpn": str(item.get("mpn") or "").strip(),
        "maker": str(item.get("manufacturer") or "").strip(),
        "package": str(item.get("package") or "").strip(),
        "part_class": part_class,
        "display_value": display_value,
        "display_tolerance": display_tolerance,
        "stock": stock,
        "unit_price": unit_price,
        "description": str(device.get("description") or device.get("Description") or "").strip(),
        "specs": specs,
        "image": image,
        "datasheet": catalog.datasheet_url(attrs.get("Datasheet") or ""),
    }
    _remember_part(part)
    return part


def _extract_ccode_prefix(query):
    """If a wildcard token targets an LCSC C-code prefix (e.g. C7301*, C730*7, *C7301*), return that C-prefix."""
    for token in str(query or "").split():
        if "*" not in token:
            continue
        for seg in token.split("*"):
            seg = seg.strip()
            if re.fullmatch(r"C\d{2,10}", seg, re.I):
                return seg.upper()
    return ""


def _row_matches_filters(row, *, family="", subgroup="", selected=None,
                         basic_only=False, in_stock_only=True):
    if in_stock_only and int(row.get("stock") or 0) <= 0:
        return False
    if basic_only and row.get("part_class") != "Basic":
        return False
    if family and row.get("family") != family:
        return False
    if subgroup and row.get("subcategory") != subgroup:
        return False
    chosen = selected or {}
    if chosen.get("part_class") and row.get("part_class") not in chosen["part_class"]:
        return False
    if chosen.get("package") and row.get("package") not in chosen["package"]:
        return False
    if chosen.get("maker") and row.get("maker") not in chosen["maker"]:
        return False
    specs = row.get("specs") or {}
    for key, vals in chosen.items():
        if key in ("package", "maker", "part_class") or not vals:
            continue
        if specs.get(key) not in vals:
            return False
    return True


def _pro_search_page(keyword, page=0, page_size=100):
    cache_key = f"pro:{keyword}:{page}:{page_size}"
    now = time.monotonic()
    with _LOCK:
        cached = _SEARCH_CACHE.get(cache_key)
        if cached is not None and now - cached[0] < SEARCH_CACHE_TTL:
            _SEARCH_CACHE.move_to_end(cache_key)
            _, tot, rows = cached[1]
            return tot, [dict(r) for r in rows]
    resp = _post_form_json(PRO_SEARCH_API, {"keyword": keyword, "currPage": page + 1, "pageSize": page_size})
    result = resp.get("result") if isinstance(resp, dict) else {}
    total = int((result or {}).get("total") or 0)
    plist = (result or {}).get("productList") or []
    rows = [_parse_pro_item(item) for item in plist if isinstance(item, dict) and item.get("number")]
    with _LOCK:
        _SEARCH_CACHE[cache_key] = (time.monotonic(), (page, total, [dict(r) for r in rows]))
        _SEARCH_CACHE.move_to_end(cache_key)
        while len(_SEARCH_CACHE) > SEARCH_CACHE_MAX:
            _SEARCH_CACHE.popitem(last=False)
    return total, rows


def _ccode_wildcard_search(prefix, *, page=0, sort=("stock", True), query="", family="", subgroup="",
                           selected=None, basic_only=False, in_stock_only=True, is_cancelled=None):
    def check_cancelled():
        if is_cancelled is not None and is_cancelled():
            raise SearchCancelled()

    check_cancelled()
    fetch_size = 40
    raw_total, first_rows = _pro_search_page(prefix, page=0, page_size=fetch_size)
    check_cancelled()
    all_rows = list(first_rows)
    max_pages = min(5, max(1, (raw_total + fetch_size - 1) // fetch_size)) if raw_total else 1
    if max_pages > 1:
        def fetch_extra(p_idx):
            check_cancelled()
            _, r = _pro_search_page(prefix, page=p_idx, page_size=fetch_size)
            return r

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max_pages - 1)) as pool:
            for extra in pool.map(fetch_extra, range(1, max_pages)):
                all_rows.extend(extra)
    check_cancelled()
    dedup = {}
    for row in all_rows:
        code = row.get("code")
        if code and code not in dedup:
            dedup[code] = row
    matched = [
        row for row in dedup.values()
        if _row_matches_filters(
            row, family=family, subgroup=subgroup, selected=selected,
            basic_only=basic_only, in_stock_only=in_stock_only,
        ) and matches_query(row, query)
    ]
    _sort_rows_local(matched, sort)
    total = len(matched)
    actual_page = min(page, max(0, (total - 1) // catalog.PAGE_SIZE)) if total else 0
    start = actual_page * catalog.PAGE_SIZE
    return actual_page, total, matched[start:start + catalog.PAGE_SIZE]


def _wildcard_search(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                     selected=None, basic_only=False, in_stock_only=True, is_cancelled=None):
    def check_cancelled():
        if is_cancelled is not None and is_cancelled():
            raise SearchCancelled()

    check_cancelled()
    ccode_prefix = _extract_ccode_prefix(query)
    if ccode_prefix:
        return _ccode_wildcard_search(
            ccode_prefix, page=page, sort=sort, query=query, family=family,
            subgroup=subgroup, selected=selected, basic_only=basic_only,
            in_stock_only=in_stock_only, is_cancelled=is_cancelled,
        )
    upstream = _pick_upstream_keyword(
        query, family=family, subgroup=subgroup, selected=selected,
        basic_only=basic_only, in_stock_only=in_stock_only,
    )
    check_cancelled()
    fetch_size = 100
    params = dict(sort=sort, query=upstream, family=family, subgroup=subgroup,
                  selected=selected, basic_only=basic_only, in_stock_only=in_stock_only,
                  page_size=fetch_size)
    _, raw_total, first_rows = _search_page(page=0, **params)
    check_cancelled()
    all_rows = list(first_rows)
    max_pages = min(5, max(1, (raw_total + fetch_size - 1) // fetch_size)) if raw_total else 1
    if max_pages > 1:
        def fetch_extra(p_idx):
            check_cancelled()
            _, _, r = _search_page(page=p_idx, **params)
            return r

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max_pages - 1)) as pool:
            for extra in pool.map(fetch_extra, range(1, max_pages)):
                all_rows.extend(extra)
    check_cancelled()
    dedup = {}
    for row in all_rows:
        code = row.get("code")
        if code and code not in dedup:
            dedup[code] = row
    matched = [row for row in dedup.values() if matches_query(row, query)]
    _sort_rows_local(matched, sort)
    total = len(matched)
    actual_page = min(page, max(0, (total - 1) // catalog.PAGE_SIZE)) if total else 0
    start = actual_page * catalog.PAGE_SIZE
    return actual_page, total, matched[start:start + catalog.PAGE_SIZE]


def _search_page(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                 selected=None, basic_only=False, in_stock_only=True, page_size=catalog.PAGE_SIZE):
    payload = _build_payload(
        page=page, sort=sort, query=query, family=family,
        subgroup=subgroup, selected=selected, basic_only=basic_only,
        in_stock_only=in_stock_only, page_size=page_size,
    )
    key = _cache_key(payload)
    while True:
        now = time.monotonic()
        with _LOCK:
            cached = _SEARCH_CACHE.get(key)
            if cached is not None and now - cached[0] < SEARCH_CACHE_TTL:
                _SEARCH_CACHE.move_to_end(key)
                p_num, tot, rows = cached[1]
                return p_num, tot, [dict(r) for r in rows]
            waiter = _IN_FLIGHT.get(key)
            if waiter is None:
                waiter = threading.Event()
                _IN_FLIGHT[key] = waiter
                owner = True
            else:
                owner = False
        if not owner:
            waiter.wait(timeout=16.0)
            continue
        break

    try:
        response = _post_json(SEARCH_API, payload)
        if response.get("code") != 200:
            raise RuntimeError(response.get("message") or "JLCPCB live catalog request failed.")
        page_info = (response.get("data") or {}).get("componentPageInfo") or {}
        total = int(page_info.get("total") or 0)
        raw_items = page_info.get("list") or []
        rows = [_parse_item(item) for item in raw_items if isinstance(item, dict) and item.get("componentCode")]
        actual_page = min(page, max(0, (total - 1) // page_size)) if total else 0

        with _LOCK:
            _SEARCH_CACHE[key] = (time.monotonic(), (actual_page, total, [dict(r) for r in rows]))
            _SEARCH_CACHE.move_to_end(key)
            while len(_SEARCH_CACHE) > SEARCH_CACHE_MAX:
                _SEARCH_CACHE.popitem(last=False)
        return actual_page, total, rows
    finally:
        with _LOCK:
            ev = _IN_FLIGHT.pop(key, None)
            if ev is not None:
                ev.set()


def search(*, page=0, sort=("stock", True), query="", family="", subgroup="",
           selected=None, basic_only=False, in_stock_only=True, focus_code="", is_cancelled=None, **_extra):
    def check_cancelled():
        if is_cancelled is not None and is_cancelled():
            raise SearchCancelled()

    check_cancelled()
    if has_wildcard(query):
        return _wildcard_search(
            page=page, sort=sort, query=query, family=family, subgroup=subgroup,
            selected=selected, basic_only=basic_only, in_stock_only=in_stock_only,
            is_cancelled=is_cancelled,
        )
    params = dict(sort=sort, query=query, family=family, subgroup=subgroup,
                  selected=selected, basic_only=basic_only, in_stock_only=in_stock_only)
    actual_page, total, rows = _search_page(page=page, **params)
    check_cancelled()
    focus = str(focus_code or "").upper()
    if not focus or not total or any(r.get("code") == focus for r in rows):
        return actual_page, total, rows

    last_page = (total - 1) // catalog.PAGE_SIZE
    if last_page <= 0:
        return actual_page, total, rows

    target = cached_part(focus) or lookup(focus)
    check_cancelled()
    if target is None or (in_stock_only and int(target.get("stock") or 0) <= 0):
        return actual_page, total, rows

    sort_key, reverse = sort
    target_val = _sort_value(target, sort_key)
    lo, hi = 0, last_page
    probes = 0
    candidate = None

    while lo <= hi and probes < 14:
        check_cancelled()
        mid = (lo + hi) // 2
        if mid == actual_page:
            m_page, m_total, m_rows = actual_page, total, rows
        else:
            m_page, m_total, m_rows = _search_page(page=mid, **params)
            probes += 1
            check_cancelled()
        if not m_rows:
            hi = mid - 1
            continue
        if any(r.get("code") == focus for r in m_rows):
            return m_page, m_total, m_rows
        first_v = _sort_value(m_rows[0], sort_key)
        last_v = _sort_value(m_rows[-1], sort_key)
        if reverse:
            if target_val > first_v:
                hi = mid - 1
            elif target_val < last_v:
                lo = mid + 1
            else:
                candidate = mid
                break
        else:
            if target_val < first_v:
                hi = mid - 1
            elif target_val > last_v:
                lo = mid + 1
            else:
                candidate = mid
                break

    center = candidate if candidate is not None else min(lo, last_page)
    for delta in (-1, 1, -2, 2, -3, 3):
        check_cancelled()
        adj = center + delta
        if 0 <= adj <= last_page and adj != actual_page and probes < 18:
            a_page, a_total, a_rows = _search_page(page=adj, **params)
            probes += 1
            check_cancelled()
            if any(r.get("code") == focus for r in a_rows):
                return a_page, a_total, a_rows

    return actual_page, total, rows


def attr_label(key):
    if key == "package":
        return "Package"
    if key == "maker":
        return "Manufacturer"
    if key == "part_class":
        return "JLCPCB class"
    return _ATTR_LABELS.get(key, key)


def _rank_attributes(rows):
    """Score live JLCPCB attributes from sampled rows into recommended quick filters & all keys."""
    if not rows:
        return [], []
    coverage = Counter()
    uniques = {}
    packages = set()
    for row in rows:
        pkg = str(row.get("package") or "").strip()
        if pkg:
            packages.add(pkg)
        specs = row.get("specs") or {}
        if not isinstance(specs, dict):
            continue
        for key, val in specs.items():
            k = str(key or "").strip()
            v = str(val or "").strip()
            if not k or not v or v == "-":
                continue
            coverage[k] += 1
            bucket = uniques.get(k)
            if bucket is None:
                uniques[k] = {v}
            else:
                bucket.add(v)

    sample_n = len(rows)
    min_cov = max(2, int(sample_n * 0.15))

    def sort_key(name):
        low = name.casefold()
        cov = coverage[name]
        uniq = len(uniques.get(name, ()))
        is_low = 1 if low in _LOW_PRIORITY_ATTRS else 0
        # Penalize constants (only 1 distinct value) or ultra-sparse keys
        flat_penalty = 1 if uniq < 2 else 0
        prio = _PRIORITY_MAP.get(low, 250)
        # Prefer high coverage & curated priority
        return (flat_penalty, is_low, prio, -cov, -uniq, low)

    all_attrs = sorted(coverage.keys(), key=sort_key)

    recommended = []
    if len(packages) >= 2:
        recommended.append(["package", "Package"])
    for name in all_attrs:
        if len(recommended) >= 6:
            break
        low = name.casefold()
        if low in _LOW_PRIORITY_ATTRS:
            continue
        if coverage[name] < min_cov or len(uniques.get(name, ())) < 2:
            continue
        recommended.append([name, attr_label(name)])

    # If a niche subcategory had few high-priority attrs, backfill with remaining multi-valued specs
    if len(recommended) < 4:
        seen = {pair[0] for pair in recommended}
        for name in all_attrs:
            if len(recommended) >= 5:
                break
            if name in seen or len(uniques.get(name, ())) < 2:
                continue
            recommended.append([name, attr_label(name)])
            seen.add(name)

    return recommended, all_attrs


def _cached_search_page(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                        selected=None, basic_only=False, in_stock_only=True, page_size=catalog.PAGE_SIZE):
    payload = _build_payload(
        page=page, sort=sort, query=query, family=family,
        subgroup=subgroup, selected=selected, basic_only=basic_only,
        in_stock_only=in_stock_only, page_size=page_size,
    )
    key = _cache_key(payload)
    now = time.monotonic()
    with _LOCK:
        cached = _SEARCH_CACHE.get(key)
        if cached is not None and now - cached[0] < SEARCH_CACHE_TTL:
            _SEARCH_CACHE.move_to_end(key)
            p_num, tot, rows = cached[1]
            return p_num, tot, [dict(r) for r in rows]
    return None


def _sample_facet_rows(*, query="", family="", subgroup="", selected=None,
                       basic_only=False, in_stock_only=True):
    """Return (rows, exact) instantly when page 0 is warm, warming page 1 in the background."""
    params = dict(
        sort=("stock", True), query=query, family=family, subgroup=subgroup,
        selected=selected, basic_only=basic_only, in_stock_only=in_stock_only,
    )
    hit0 = _cached_search_page(page=0, **params)
    if hit0 is not None:
        _, total0, rows0 = hit0
        rows = list(rows0)
        if (family or subgroup) and total0 > catalog.PAGE_SIZE:
            hit1 = _cached_search_page(page=1, **params)
            if hit1 is not None:
                rows.extend(hit1[2])
            else:
                threading.Thread(target=lambda: _search_page(page=1, **params), daemon=True).start()
        return rows, total0 <= len(rows)

    _, total0, rows0 = _search_page(page=0, **params)
    rows = list(rows0)
    if (family or subgroup) and total0 > catalog.PAGE_SIZE:
        hit1 = _cached_search_page(page=1, **params)
        if hit1 is not None:
            rows.extend(hit1[2])
        else:
            threading.Thread(target=lambda: _search_page(page=1, **params), daemon=True).start()
    return rows, total0 <= len(rows)


def discover_attributes(family="", subgroup="", *, in_stock_only=True):
    cache_key = (str(family or ""), str(subgroup or ""), bool(in_stock_only))
    now = time.monotonic()
    with _LOCK:
        hit = _ATTR_CACHE.get(cache_key)
        if hit is not None and now - hit[0] < ATTR_CACHE_TTL:
            _ATTR_CACHE.move_to_end(cache_key)
            return hit[1]

    if not family and not subgroup:
        return {"recommended": [], "keys": list(catalog.FIELDS)}

    _, total, rows = _search_page(
        page=0, sort=("stock", True), family=family, subgroup=subgroup,
        in_stock_only=in_stock_only,
    )
    # Pre-warm facet scope (page 1) in the background so clicking any quick filter opens instantly!
    if total > catalog.PAGE_SIZE:
        threading.Thread(
            target=lambda: _sample_facet_rows(family=family, subgroup=subgroup, in_stock_only=in_stock_only),
            daemon=True,
        ).start()
    recommended, attrs = _rank_attributes(rows)
    all_keys = list(catalog.FIELDS) + [k for k in attrs if k not in catalog.FIELDS]
    result = {"recommended": recommended, "keys": all_keys}
    with _LOCK:
        _ATTR_CACHE[cache_key] = (time.monotonic(), result)
        _ATTR_CACHE.move_to_end(cache_key)
        while len(_ATTR_CACHE) > ATTR_CACHE_MAX:
            _ATTR_CACHE.popitem(last=False)
    return result


_UNIT_NUM_RE = re.compile(
    r"^[±+-]?\s*(\d+(?:\.\d+)?)\s*([pnumµμkKMG]?)\s*(?:Ω|ohm|ohms|f|h|r|v|a|w|hz|mm|cm|m|s|db|%|ppm|p)?\b",
    re.I,
)


def _sort_number(text):
    mag = catalog.magnitude(text)
    if mag is not None:
        return mag
    head = str(text or "").split("@", 1)[0].strip().replace(",", ".")
    match = _UNIT_NUM_RE.match(head)
    if not match:
        return None
    num = float(match.group(1))
    prefix = match.group(2).replace("µ", "u").replace("μ", "u")
    if prefix == "K":
        prefix = "k"
    return num * catalog.PREFIXES.get(prefix, 1.0)


def _sort_facet_options(key, counts):
    items = list(counts.items())
    if key not in ("package", "maker", "part_class") and len(items) >= 2:
        parsed = []
        numeric_hits = 0
        for opt, cnt in items:
            mag = _sort_number(opt)
            if mag is not None:
                numeric_hits += 1
            parsed.append((opt, cnt, mag))
        if numeric_hits / len(items) >= 0.65:
            parsed.sort(key=lambda t: (t[2] is None, t[2] if t[2] is not None else 0.0, -t[1], t[0].lower()))
            return [(opt, cnt) for opt, cnt, _ in parsed]
    items.sort(key=lambda item: (-item[1], item[0].lower(), item[0]))
    return items


def facet_options(key, term="", page=0, *, query="", family="", subgroup="",
                  selected=None, basic_only=False, in_stock_only=True, **_extra):
    term_clean = str(term or "").strip()
    term_low = term_clean.lower()
    if key == "part_class":
        options = [(name, 0) for name in ("Basic", "Preferred", "Extended") if not term_low or term_low in name.lower()]
        start = page * catalog.FACET_SIZE
        chunk = options[start:start + catalog.FACET_SIZE]
        return chunk, len(options) > start + catalog.FACET_SIZE

    if not key:
        return [], False

    # Sample top live parts in the current scope (ignoring the facet being edited).
    other_selected = {k: v for k, v in (selected or {}).items() if k != key and v}
    counts = Counter()
    is_builtin = key in ("package", "maker")

    rows, exact = _sample_facet_rows(
        query=query, family=family, subgroup=subgroup,
        selected=other_selected, basic_only=basic_only,
        in_stock_only=in_stock_only,
    )
    for row in rows:
        val = str(row.get(key) or "").strip() if is_builtin else str((row.get("specs") or {}).get(key) or "").strip()
        if val and val != "-":
            counts[val] += 1

    # Ensure currently selected choices stay visible even if outside sampled pages.
    for val in (selected or {}).get(key) or ():
        if val and val not in counts:
            counts[val] = 0

    matched = {
        opt: cnt for opt, cnt in counts.items()
        if not term_low or term_low in opt.lower()
    }

    # Only probe live JLCPCB by keyword when the user typed >= 2 chars and there are zero local matches.
    if len(term_clean) >= 2 and not matched:
        probe_query = f"{query} {term_clean}".strip() if query else term_clean
        try:
            _, _, probed = _search_page(
                page=0, sort=("stock", True), query=probe_query, family=family,
                subgroup=subgroup, selected=other_selected, basic_only=basic_only,
                in_stock_only=in_stock_only,
            )
            for row in probed:
                val = str(row.get(key) or "").strip() if is_builtin else str((row.get("specs") or {}).get(key) or "").strip()
                if val and val != "-" and term_low in val.lower() and val not in matched:
                    matched[val] = 1
            exact = False
        except (OSError, ValueError, RuntimeError):
            pass

    ordered = _sort_facet_options(key, matched)
    start = page * catalog.FACET_SIZE
    chunk = [(opt, cnt if exact else 0) for opt, cnt in ordered[start:start + catalog.FACET_SIZE]]
    return chunk, len(ordered) > start + catalog.FACET_SIZE


def count_matches(*, query="", family="", subgroup="", selected=None,
                  basic_only=False, in_stock_only=True, **_extra):
    """Lightweight live count of matching parts using pageSize=1 (or wildcard-filtered count)."""
    if has_wildcard(query):
        _, total, _ = _wildcard_search(
            page=0, sort=("stock", True), query=query, family=family,
            subgroup=subgroup, selected=selected, basic_only=basic_only,
            in_stock_only=in_stock_only,
        )
        return int(total)
    _, total, _ = _search_page(
        page=0, sort=("stock", True), query=query, family=family,
        subgroup=subgroup, selected=selected, basic_only=basic_only,
        in_stock_only=in_stock_only, page_size=1,
    )
    return int(total)


def lookup(code):
    code = str(code or "").upper()
    if not catalog.CODE.fullmatch(code):
        return None
    hit = cached_part(code)
    if hit is not None:
        return hit
    payload = {
        "currentPage": 1,
        "pageSize": 10,
        "keyword": code,
        "searchSource": "search",
        "stockFlag": False,
    }
    response = _post_json(SEARCH_API, payload)
    if response.get("code") != 200:
        return None
    items = ((response.get("data") or {}).get("componentPageInfo") or {}).get("list") or []
    for item in items:
        if isinstance(item, dict) and str(item.get("componentCode") or "").upper() == code:
            return _parse_item(item)
    return None


def lookup_many(codes, *, max_fetch=24):
    clean = []
    seen = set()
    for raw in codes:
        code = str(raw or "").upper()
        if code not in seen and catalog.CODE.fullmatch(code):
            seen.add(code)
            clean.append(code)
    found = {}
    missing = []
    for code in clean:
        hit = cached_part(code)
        if hit is not None:
            found[code] = hit
        else:
            missing.append(code)
    if not missing:
        return found
    to_fetch = missing[:max_fetch]

    def fetch_one(code):
        try:
            return code, lookup(code)
        except (OSError, ValueError, RuntimeError):
            return code, None

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(to_fetch))) as pool:
        for code, part in pool.map(fetch_one, to_fetch):
            if part is not None:
                found[code] = part
    return found


def batch_stock(codes):
    clean = [str(c).upper() for c in codes if catalog.CODE.fullmatch(str(c))]
    if not clean:
        return {}
    updates = {}
    for start in range(0, len(clean), 80):
        chunk = clean[start:start + 80]
        data = json.loads(catalog.download(catalog.STOCK_API, payload={"numbers": chunk, "path": "1"}, limit=2_000_000))
        for row in data.get("result") or []:
            code = str(row.get("component_code") or "").upper()
            if not code:
                continue
            stock = 0 if int(row.get("onSale", 1)) == 0 else int(row.get("stock_num") or 0)
            tiers = sorted(row.get("priceList") or [], key=lambda t: float(t.get("startNumber") or 0))
            unit_price = None
            for tier in tiers:
                try:
                    val = float(tier.get("price") or 0)
                    if val > 0:
                        unit_price = val
                        break
                except (TypeError, ValueError):
                    continue
            updates[code] = (stock, unit_price)
    return updates


def overlay_live_stock(rows, *, sort_key="stock", descending=True):
    if not rows:
        return False
    try:
        fresh = batch_stock([row["code"] for row in rows if row.get("code")])
    except (OSError, ValueError, RuntimeError):
        return False
    if not fresh:
        return False
    for row in rows:
        code = row.get("code")
        if code in fresh:
            stock, price = fresh[code]
            row["stock"] = stock
            if price is not None:
                row["unit_price"] = price
    if sort_key == "stock":
        rows.sort(key=lambda r: (r.get("stock") or 0), reverse=descending)
    return True
