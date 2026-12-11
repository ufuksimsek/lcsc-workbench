"""Private stdio bridge from the Altium panel to the live JLCPCB Workbench backend."""

import json
import sys
import threading
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

import altium
import cad_preview
import catalog
import jlcpcb_live
import jlcpcb_rules
import jlcpcb_stackup

CACHE_FILE = Path(__file__).resolve().parent / "data" / "parts_cache.json"
WRITE = threading.Lock()
CHANGE = threading.Lock()
SEARCH_LOCK = threading.Lock()
LIVE_SEARCH_GEN = 0
PART_FIELDS = ("code", "family", "subcategory", "mpn", "maker", "package", "part_class",
               "display_value", "display_tolerance", "stock", "unit_price", "description", "specs", "image")

jlcpcb_live.load_disk_cache(CACHE_FILE)


@lru_cache(maxsize=128)
def selected_media(code, filename):
    return catalog.product_media(code, filename, jlcpcb_live.cached_datasheet(code))


def _persist_cache_async(codes=None):
    snapshot = list(codes) if codes is not None else None
    threading.Thread(target=jlcpcb_live.save_disk_cache, args=(CACHE_FILE, snapshot), daemon=True).start()


def send(message):
    with WRITE:
        print(json.dumps(message, ensure_ascii=False), flush=True)


def filters(data):
    chosen = data.get("selected", {})
    result = {key: str(data.get(key, ""))[:250] for key in ("query", "family", "subgroup")}
    result["selected"] = {key[:250]: tuple(str(value)[:1000] for value in vals[:150])
                          for key, vals in list(chosen.items())[:10] if isinstance(vals, list)}
    result["basic_only"] = data.get("basicOnly") is True
    result["in_stock_only"] = data.get("inStockOnly", True) is not False
    if data.get("onlyInstalled"):
        result["codes"] = list(altium.installed())
    elif data.get("onlyFavorites"):
        favs = data.get("favoriteCodes", [])
        result["codes"] = [str(c).upper() for c in (favs if isinstance(favs, list) else [])[:500]
                           if catalog.CODE.fullmatch(str(c))]
    return result


def _matches_query(part, query):
    return jlcpcb_live.matches_query(part, query)


def _sort_rows(rows, sort_key, descending):
    if sort_key == "mpn":
        rows.sort(
            key=lambda r: (str(r.get("mpn") or r.get("code") or "").casefold(), str(r.get("code") or "")),
            reverse=descending,
        )
    elif sort_key == "unit_price":
        rows.sort(
            key=lambda r: float(r["unit_price"]) if isinstance(r.get("unit_price"), (int, float)) and r["unit_price"] > 0 else 1e18,
            reverse=descending,
        )
    else:
        rows.sort(key=lambda r: int(r.get("stock") or 0), reverse=descending)


def _summarize_categories(rows):
    counts = {}
    for row in rows:
        fam = str(row.get("family") or "").strip() or "Uncategorized"
        sub = str(row.get("subcategory") or "").strip()
        key = (fam, sub)
        counts[key] = counts.get(key, 0) + 1
    return [[fam, sub, cnt] for (fam, sub), cnt in sorted(counts.items(), key=lambda kv: (kv[0][0].casefold(), kv[0][1].casefold()))]


def existing_rows(query="", family="", subgroup=""):
    installed = altium.installed()
    codes = list(installed.keys())
    resolved = jlcpcb_live.lookup_many(codes) if codes else {}
    if resolved:
        _persist_cache_async(resolved.keys())
    all_rows = []
    for code, item in installed.items():
        row = resolved.get(code) or {
            "code": code, "mpn": item["name"].rsplit("__", 1)[0],
            "family": "Uncategorized", "subcategory": "", "stock": 0, "specs": {},
        }
        if not row.get("family"):
            row = {**row, "family": "Uncategorized"}
        all_rows.append(row)
    categories = _summarize_categories(all_rows)
    result = []
    for row in all_rows:
        if family and row.get("family") != family:
            continue
        if subgroup and (row.get("subcategory") or "") != subgroup:
            continue
        if _matches_query(row, query):
            result.append({key: row.get(key) for key in PART_FIELDS})
    return result, categories


def favorite_rows(favorite_codes, query="", *, sort="stock", descending=True, page=0):
    resolved = jlcpcb_live.lookup_many(favorite_codes) if favorite_codes else {}
    if resolved:
        _persist_cache_async(resolved.keys())
    matched = [dict(part) for part in resolved.values() if _matches_query(part, query)]
    if matched:
        jlcpcb_live.overlay_live_stock(matched, sort_key=None)
    _sort_rows(matched, sort, descending)
    total = len(matched)
    actual_page = min(page, max(0, (total - 1) // catalog.PAGE_SIZE)) if total else 0
    slice_rows = matched[actual_page * catalog.PAGE_SIZE:(actual_page + 1) * catalog.PAGE_SIZE]
    return {
        "page": actual_page,
        "total": total,
        "source": "live",
        "rows": [{key: row.get(key) for key in PART_FIELDS} for row in slice_rows],
    }


def _handle_rules(data):
    action = str(data.get("rulesAction") or data.get("mode") or "preview")
    options = data.get("options") if isinstance(data.get("options"), dict) else data
    overrides = data.get("overrides") if isinstance(data.get("overrides"), dict) else None
    if action == "export":
        target = str(data.get("path", "")).strip()
        if not target:
            raise ValueError("Choose a destination path for the .RUL file.")
        return jlcpcb_rules.export_rul(target, options, overrides)
    if action == "exportPack":
        target = str(data.get("path", "")).strip()
        if not target:
            raise ValueError("Choose a destination folder for the .RUL preset pack.")
        files = jlcpcb_rules.export_preset_pack(target)
        return {
            "folder": str(Path(target).expanduser()),
            "count": len(files),
            "files": files,
        }
    preview = jlcpcb_rules.preview_rules(options, overrides)
    try:
        preview["defaultFolder"] = altium.settings().get("publications") or ""
    except (OSError, RuntimeError):
        preview["defaultFolder"] = ""
    return preview


def _handle_stackup(data):
    action = str(data.get("stackupAction") or data.get("mode") or "preview")
    options = data.get("options") if isinstance(data.get("options"), dict) else data
    layer_roles = data.get("layerRoles") if isinstance(data.get("layerRoles"), dict) else None
    if action == "generateText":
        cfg, selected, _, annotated = jlcpcb_stackup.resolve_stackup(options, layer_roles)
        return {
            "stackupText": jlcpcb_stackup.generate_stackup_text(cfg, layer_roles),
            "layers": selected["layers"],
            "layerSpecs": annotated,
            "code": selected["code"],
            "filename": jlcpcb_stackup.suggested_filename(cfg, selected["code"]),
        }
    if action == "export":
        target = str(data.get("path", "")).strip()
        if not target:
            raise ValueError("Choose a destination path for the .stackup file.")
        return jlcpcb_stackup.export_stackup(target, options, layer_roles)
    if action == "exportPack":
        target = str(data.get("path", "")).strip()
        if not target:
            raise ValueError("Choose a destination folder for the .stackup preset pack.")
        files = jlcpcb_stackup.export_preset_pack(target)
        return {
            "folder": str(Path(target).expanduser()),
            "count": len(files),
            "files": files,
        }
    preview = jlcpcb_stackup.preview_stackup(options, layer_roles)
    try:
        preview["defaultFolder"] = altium.settings().get("publications") or ""
    except (OSError, RuntimeError):
        preview["defaultFolder"] = ""
    return preview


def handle(command, data, progress):
    if command == "rules":
        return _handle_rules(data)
    if command == "stackup":
        return _handle_stackup(data)
    if command == "settings":
        if data.get("rulesAction"):
            return _handle_rules(data)
        if data.get("stackupAction"):
            return _handle_stackup(data)
        with CHANGE:
            return altium.save_settings(data) if data.get("save") is True else altium.settings()
    if command == "summary":
        groups = catalog.load_categories()
        summary = {
            "ready": True,
            "live": True,
            "groups": groups,
            "familyLabels": catalog.FAMILY_LABELS,
        }
        try:
            return {**summary, "installed": altium.installed()}
        except (OSError, RuntimeError) as error:
            return {**summary, "installed": {}, "libraryError": str(error)}
    if command == "installed":
        return altium.installed()
    if command == "keys":
        family = str(data.get("family", ""))[:250]
        subgroup = str(data.get("subgroup", ""))[:250]
        in_stock_only = data.get("inStockOnly", True) is not False
        discovered = jlcpcb_live.discover_attributes(family, subgroup, in_stock_only=in_stock_only)
        if data.get("recommended") is True:
            return discovered["recommended"]
        return discovered["keys"]
    if command == "facet":
        query = filters(data)
        page = max(0, min(int(data.get("page", 0)), 100_000))
        key, term = str(data.get("key", ""))[:250], str(data.get("term", ""))[:250]
        options, more = jlcpcb_live.facet_options(key, term, page, **query)
        return {"options": options, "more": more}
    if command == "count":
        query = filters(data)
        return {"total": jlcpcb_live.count_matches(**query)}
    if command == "search":
        query = filters(data)
        page = max(0, min(int(data.get("page", 0)), 100_000))
        sort = data.get("sort", "stock")
        if sort not in ("stock", "unit_price", "mpn"):
            sort = "stock"
        descending = bool(data.get("descending", sort == "stock"))

        if data.get("onlyInstalled"):
            rows, categories = existing_rows(query["query"], query["family"], query["subgroup"])
            if rows:
                jlcpcb_live.overlay_live_stock(rows, sort_key=None)
            _sort_rows(rows, sort, descending)
            count = len(rows)
            actual_page = min(page, max(0, (count - 1) // catalog.PAGE_SIZE)) if count else 0
            page_rows = rows[actual_page * catalog.PAGE_SIZE:(actual_page + 1) * catalog.PAGE_SIZE]
            return {"page": actual_page, "total": count, "source": "live", "rows": page_rows, "categories": categories}

        if data.get("onlyFavorites"):
            return favorite_rows(
                query.get("codes") or [], query["query"],
                sort=sort, descending=descending, page=page,
            )

        focus_code = str(data.get("focusCode", "")).upper()
        valid_focus = focus_code if catalog.CODE.fullmatch(focus_code) else ""

        global LIVE_SEARCH_GEN
        with SEARCH_LOCK:
            LIVE_SEARCH_GEN += 1
            my_gen = LIVE_SEARCH_GEN

        try:
            live_page, live_total, live_rows = jlcpcb_live.search(
                page=page, sort=(sort, descending), focus_code=valid_focus,
                is_cancelled=lambda: LIVE_SEARCH_GEN != my_gen, **query,
            )
            return {
                "page": live_page,
                "total": live_total,
                "source": "live",
                "rows": [{key: row.get(key) for key in PART_FIELDS} for row in live_rows],
            }
        except jlcpcb_live.SearchCancelled:
            return {"page": 0, "total": 0, "rows": [], "cancelled": True}
    if command == "refresh":
        jlcpcb_live.clear_cache()
        selected_media.cache_clear()
        return True
    code = str(data.get("code", "")).upper()
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    if command == "model3d":
        if data.get("installed") is True:
            local_model = altium.preview_model(code)
            if local_model and local_model.get("models"):
                return local_model
        return cad_preview.easyeda_model(code)
    if command == "live":
        return catalog.live(code)
    if command == "photos":
        kind = data.get("kind")
        filename = str(data.get("image", ""))[:500]
        if kind == "cad":
            result = dict(cad_preview.drawings(code))
            part = jlcpcb_live.cached_part(code)
            designator = ""
            if part and len(result.get("symbols") or ()) <= 1:
                cat = altium.passive_category(part)
                if cat:
                    cfg = altium.settings()
                    if cfg["resistorStyle"] != "lcsc":
                        val = altium.passive_display_value(part, cat)
                        std_svg = cad_preview.standard_passive_symbol_svg(
                            part, cat,
                            resistor_style=cfg["resistorStyle"],
                            passive_span=cfg["passiveSpan"],
                            value=val,
                        )
                        if std_svg:
                            result["symbol"] = std_svg
                            result["symbols"] = [std_svg]
                            result["standardSymbol"] = True
                            result["symbolPins"] = cad_preview.standard_passive_symbol_pins(
                                part, cat, passive_span=cfg["passiveSpan"],
                            )
                            designator = {"Resistors": "R?", "Capacitors": "C?", "Inductors": "L?", "FerriteBeads": "FB?"}.get(cat, "")
            if "symbolPins" not in result:
                result["symbolPins"] = cad_preview.symbol_pins(code)
            if not designator:
                designator = cad_preview.easyeda_designator(code)
            if designator:
                result["designator"] = designator
            altium_fp, fp_pads = cad_preview.detailed_footprint_data(code)
            if altium_fp:
                result["footprint"] = altium_fp
            if fp_pads:
                result["footprintPads"] = fp_pads
            return result
        if kind == "metadata":
            return selected_media(code, filename)
        if kind == "openDatasheet":
            url = selected_media(code, filename)["datasheet"]
            if not url or not webbrowser.open(url, new=2):
                raise RuntimeError("Could not open the datasheet.")
            return True
        return catalog.photos(code, filename)
    if command == "place":
        with CHANGE:
            return altium.place_part(code)
    if command == "remove":
        with CHANGE:
            return altium.remove_part(code)
    if command == "add":
        with CHANGE:
            part = jlcpcb_live.cached_part(code) or jlcpcb_live.lookup(code)
            if part is None:
                raise RuntimeError("This part was not found on JLCPCB.")
            _persist_cache_async([code])
            return altium.add_part(
                part, progress,
                reimport=data.get("reimport") is True,
                place_after=data.get("placeAfterAdd") is True,
                designator=data.get("designator"),
            )
    raise ValueError("Unknown panel action.")


def dispatch(request):
    token = request["id"]
    try:
        result = handle(request["action"], request.get("data", {}),
                        lambda text, percent=None: send({"id": token, "progress": text,
                                                         **({"percent": percent} if percent is not None else {})}))
        send({"id": token, "result": result})
    except Exception as error:
        send({"id": token, "error": str(error) or type(error).__name__})


def watch_saved_library(stopped):
    observed = handled = None
    while not stopped.wait(1):
        candidate = altium.pending_library_build()
        if candidate is None or candidate != observed:
            observed = candidate
            continue
        if candidate == handled or not CHANGE.acquire(blocking=False):
            continue
        try:
            if stopped.is_set() or altium.pending_library_build() != candidate:
                continue
            handled = candidate
            if altium.apply_saved_library() and not stopped.is_set():
                send({"librarySync": "Library changes applied to LCSC.IntLib."})
        except (RuntimeError, OSError) as error:
            if not stopped.is_set():
                send({"librarySync": f"Could not apply library changes. {error}", "error": True})
        finally:
            CHANGE.release()


if __name__ == "__main__":
    stopped = threading.Event()
    threading.Thread(target=watch_saved_library, args=(stopped,), daemon=True).start()
    with ThreadPoolExecutor(max_workers=6) as pool:
        try:
            for line in sys.stdin:
                try:
                    request = json.loads(line)
                    if isinstance(request, dict) and type(request.get("id")) is int:
                        pool.submit(dispatch, request)
                except ValueError:
                    continue
        finally:
            stopped.set()
