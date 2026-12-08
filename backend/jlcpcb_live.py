"""Live JLCPCB catalog search and batch stock overlay."""

import json
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import closing
from urllib.request import Request, urlopen

import catalog

SEARCH_API = "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2"
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LCSC-Workbench/1.0",
}
SEARCH_CACHE_TTL = 45.0
SEARCH_CACHE_MAX = 64
PART_CACHE_MAX = 4000
LIVE_SELECTED_KEYS = frozenset({"package", "maker", "part_class"})
LIVE_SORT_KEYS = frozenset({"stock", "unit_price"})

_LOCK = threading.Lock()
_SEARCH_CACHE: OrderedDict[tuple, tuple[float, tuple[int, int, list[dict]]]] = OrderedDict()
_PART_CACHE: OrderedDict[str, dict] = OrderedDict()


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
        return _PART_CACHE.get(str(code or "").upper())


def cached_datasheet(code):
    part = cached_part(code)
    return catalog.datasheet_url(part.get("datasheet", "")) if part else ""


def clear_cache():
    with _LOCK:
        _SEARCH_CACHE.clear()
        _PART_CACHE.clear()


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
    family = catalog.FAMILY_ALIASES.get(raw_parent, raw_parent or "Diğer")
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


def can_search(*, query="", family="", subgroup="", value="", max_tolerance="", codes=None,
               selected=None, ranges=None, basic_only=False, sort="stock", focus_code="", **_extra):
    if codes is not None or focus_code:
        return False
    if value or max_tolerance or ranges:
        return False
    if family == "Diğer":
        return False
    if sort not in LIVE_SORT_KEYS:
        return False
    chosen = selected or {}
    for key, values in chosen.items():
        if not values:
            continue
        if key not in LIVE_SELECTED_KEYS:
            return False
        if key == "part_class" and len(values) > 1:
            return False
    return True


def _build_payload(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                   selected=None, basic_only=False):
    sort_key, reverse = sort
    payload = {
        "currentPage": page + 1,
        "pageSize": catalog.PAGE_SIZE,
        "searchSource": "search",
        "stockFlag": True,
        "sortMode": "STOCK_SORT" if sort_key == "stock" else "PRICE_SORT",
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
    return payload


def _cache_key(payload):
    return json.dumps(payload, sort_keys=True, ensure_ascii=False)


def search(*, page=0, sort=("stock", True), query="", family="", subgroup="",
           selected=None, basic_only=False, **_extra):
    payload = _build_payload(
        page=page, sort=sort, query=query, family=family,
        subgroup=subgroup, selected=selected, basic_only=basic_only,
    )
    key = _cache_key(payload)
    now = time.monotonic()
    with _LOCK:
        cached = _SEARCH_CACHE.get(key)
        if cached is not None and now - cached[0] < SEARCH_CACHE_TTL:
            _SEARCH_CACHE.move_to_end(key)
            p_num, tot, rows = cached[1]
            return p_num, tot, [dict(r) for r in rows]

    response = _post_json(SEARCH_API, payload)
    if response.get("code") != 200:
        raise RuntimeError(response.get("message") or "JLCPCB live catalog request failed.")
    page_info = (response.get("data") or {}).get("componentPageInfo") or {}
    total = int(page_info.get("total") or 0)
    raw_items = page_info.get("list") or []
    rows = [_parse_item(item) for item in raw_items if isinstance(item, dict) and item.get("componentCode")]
    actual_page = min(page, max(0, (total - 1) // catalog.PAGE_SIZE)) if total else 0

    with _LOCK:
        _SEARCH_CACHE[key] = (time.monotonic(), (actual_page, total, [dict(r) for r in rows]))
        _SEARCH_CACHE.move_to_end(key)
        while len(_SEARCH_CACHE) > SEARCH_CACHE_MAX:
            _SEARCH_CACHE.popitem(last=False)

    return actual_page, total, rows


def lookup(code):
    code = str(code or "").upper()
    if not catalog.CODE.fullmatch(code):
        return None
    hit = cached_part(code)
    if hit is not None:
        return dict(hit)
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


def sync_local_stock(database, rows):
    """Best-effort update of cached local SQLite stock/unit_price for matched rows."""
    if not rows or not database.is_file():
        return
    updates = [
        (int(row["stock"]), row["unit_price"], row["code"])
        for row in rows
        if row.get("code") and isinstance(row.get("stock"), int)
    ]
    if not updates:
        return
    try:
        with closing(sqlite3.connect(database, timeout=1.5)) as db, db:
            db.executemany(
                "UPDATE parts SET stock = ?, unit_price = COALESCE(?, unit_price) WHERE code = ?",
                updates,
            )
    except sqlite3.Error:
        pass
