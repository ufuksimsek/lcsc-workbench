"""Pure live JLCPCB catalog search, facets, lookup, and lightweight part cache."""

import concurrent.futures
import json
import os
import threading
import time
from collections import Counter, OrderedDict
from pathlib import Path
from urllib.request import Request, urlopen

import catalog

SEARCH_API = "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2"
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LCSC-Workbench/1.0",
}
SEARCH_CACHE_TTL = 45.0
SEARCH_CACHE_MAX = 96
PART_CACHE_MAX = 4000
PERSIST_CACHE_MAX = 600

_LOCK = threading.Lock()
_SEARCH_CACHE: OrderedDict[str, tuple[float, tuple[int, int, list[dict]]]] = OrderedDict()
_PART_CACHE: OrderedDict[str, dict] = OrderedDict()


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


def clear_all_caches():
    with _LOCK:
        _SEARCH_CACHE.clear()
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


def _build_payload(*, page=0, sort=("stock", True), query="", family="", subgroup="",
                   selected=None, basic_only=False, in_stock_only=True, page_size=catalog.PAGE_SIZE):
    sort_key, reverse = sort
    payload = {
        "currentPage": page + 1,
        "pageSize": page_size,
        "searchSource": "search",
        "stockFlag": bool(in_stock_only),
        "sortMode": "PRICE_SORT" if sort_key == "unit_price" else "STOCK_SORT",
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


def _sort_value(row, sort_key):
    if sort_key == "stock":
        return int(row.get("stock") or 0)
    price = row.get("unit_price")
    return float(price) if isinstance(price, (int, float)) and price > 0 else 1e18


def _search_page(*, page=0, sort=("stock", True), query="", family="", subgroup="",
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


def search(*, page=0, sort=("stock", True), query="", family="", subgroup="",
           selected=None, basic_only=False, in_stock_only=True, focus_code="", is_cancelled=None, **_extra):
    def check_cancelled():
        if is_cancelled is not None and is_cancelled():
            raise SearchCancelled()

    check_cancelled()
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


def facet_options(key, term="", page=0, *, query="", family="", subgroup="",
                  selected=None, basic_only=False, in_stock_only=True, **_extra):
    term_low = str(term or "").strip().lower()
    if key == "part_class":
        options = [(name, 0) for name in ("Basic", "Preferred", "Extended") if not term_low or term_low in name.lower()]
        start = page * catalog.FACET_SIZE
        chunk = options[start:start + catalog.FACET_SIZE]
        return chunk, len(options) > start + catalog.FACET_SIZE

    if key not in ("package", "maker"):
        return [], False

    # Sample top live parts in the current scope (ignoring the facet being edited).
    other_selected = {k: v for k, v in (selected or {}).items() if k != key and v}
    counts = Counter()
    for sample_page in (0, 1):
        _, total, rows = _search_page(
            page=sample_page, sort=("stock", True), query=query, family=family,
            subgroup=subgroup, selected=other_selected, basic_only=basic_only,
            in_stock_only=in_stock_only,
        )
        for row in rows:
            val = str(row.get(key) or "").strip()
            if val:
                counts[val] += 1
        if len(rows) < catalog.PAGE_SIZE or total <= (sample_page + 1) * catalog.PAGE_SIZE:
            break

    # Also ensure currently selected choices stay visible even if outside top 160.
    for val in (selected or {}).get(key) or ():
        if val and val not in counts:
            counts[val] = 0

    filtered = [
        (opt, cnt) for opt, cnt in counts.items()
        if not term_low or term_low in opt.lower()
    ]
    filtered.sort(key=lambda item: (-item[1], item[0].lower(), item[0]))
    start = page * catalog.FACET_SIZE
    chunk = filtered[start:start + catalog.FACET_SIZE]
    return chunk, len(filtered) > start + catalog.FACET_SIZE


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
