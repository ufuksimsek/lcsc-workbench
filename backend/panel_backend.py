"""Private stdio bridge from the Altium panel to the existing Workbench backend."""

import json
import sqlite3
import sys
import threading
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import lru_cache
from pathlib import Path

import altium
import cad_preview
import catalog
import jlcpcb_live
from category_filters import recommended_filters
from numeric_filters import UNITS, parse_ranges

DB = Path(__file__).resolve().parent / "data" / "catalog.sqlite"
WRITE = threading.Lock()
CHANGE = threading.Lock()
SEARCH_LOCK = threading.Lock()
ACTIVE_SEARCH_DB = None
PART_FIELDS = ("code", "family", "subcategory", "mpn", "maker", "package", "part_class",
               "display_value", "display_tolerance", "stock", "unit_price", "description", "specs", "image")


@lru_cache(maxsize=128)
def selected_media(code, filename):
    archived = jlcpcb_live.cached_datasheet(code) or (catalog.archived_datasheet(DB, code) if DB.is_file() else "")
    return catalog.product_media(code, filename, archived)


def _sync_stock_async(rows):
    if not rows or not DB.is_file():
        return
    snapshot = [{"code": r.get("code"), "stock": r.get("stock"), "unit_price": r.get("unit_price")} for r in rows]
    threading.Thread(target=jlcpcb_live.sync_local_stock, args=(DB, snapshot), daemon=True).start()


def send(message):
    with WRITE:
        print(json.dumps(message, ensure_ascii=False), flush=True)


def filters(data):
    chosen = data.get("selected", {})
    result = {key: str(data.get(key, ""))[:250] for key in ("query", "family", "subgroup", "value", "max_tolerance")}
    result["selected"] = {key[:250]: tuple(str(value)[:1000] for value in vals[:150])
                          for key, vals in list(chosen.items())[:30] if isinstance(vals, list)}
    result["ranges"] = requested_ranges(data)
    result["basic_only"] = data.get("basicOnly") is True
    if data.get("onlyInstalled"):
        result["codes"] = list(altium.installed())
    elif data.get("onlyFavorites"):
        favs = data.get("favoriteCodes", [])
        result["codes"] = [str(c).upper() for c in (favs if isinstance(favs, list) else [])[:500]
                           if catalog.CODE.fullmatch(str(c))]
    return result


def requested_ranges(data):
    return {key[:250]: tuple(str(raw.get(bound, "")).strip()[:40] for bound in ("min", "max"))
            for key, raw in list(data.get("ranges", {}).items())[:30] if isinstance(raw, dict)}


def existing_rows(query=""):
    installed = altium.installed()
    with closing(sqlite3.connect(DB)) as db:
        db.row_factory = sqlite3.Row
        rows = {row["code"]: dict(row, specs=json.loads(row["attributes"])) for row in db.execute(
            f"SELECT p.*, {catalog.PART_SEARCH_TEXT} AS search_text FROM parts p "
            "WHERE code IN (SELECT value FROM json_each(?))",
            (json.dumps(list(installed)),))}
    result = []
    for code, item in installed.items():
        row = rows.get(code, {"code": code, "mpn": item["name"].rsplit("__", 1)[0], "stock": 0})
        haystack = row.get("search_text") or f"{code} {row['mpn']}"
        if all(token.casefold() in haystack.casefold() for token in query.split()):
            result.append({key: row.get(key) for key in PART_FIELDS})
    return result


def handle(command, data, progress):
    if command == "settings":
        with CHANGE:
            return altium.save_settings(data) if data.get("save") is True else altium.settings()
    if command == "summary":
        if data.get("refreshPlan") is True:
            return catalog.refresh_plan(DB)
        ready = DB.is_file()
        if ready:
            with CHANGE:
                catalog.optimize_filters(DB)
                catalog.upgrade_categories(DB)
                catalog.upgrade_search(DB)
                catalog.upgrade_price(DB)
            full, total, date, groups = catalog.summary(DB)
        else:
            full, total, date, groups = False, 0, "—", []
        sample = ready and catalog.is_sample(DB)
        refreshed_at = int(DB.stat().st_mtime) if ready and not sample else None
        summary = {"ready": ready, "sample": sample, "full": full, "total": total, "date": date,
                   "refreshedAt": refreshed_at, "groups": groups,
                   "familyLabels": catalog.FAMILY_LABELS, "rangeUnits": UNITS}
        try:
            return {**summary, "installed": altium.installed()}
        except (OSError, RuntimeError) as error:
            return {**summary, "installed": {}, "libraryError": str(error)}
    if command == "installed":
        return altium.installed()
    if command == "keys":
        if data.get("validateRanges") is True:
            parse_ranges(requested_ranges(data))
            return True
        if not DB.is_file():
            return []
        family, subgroup = str(data.get("family", "")), str(data.get("subgroup", ""))
        if data.get("recommended") is True:
            return recommended_filters(DB, family, subgroup)
        return catalog.facet_keys(DB, family, subgroup)
    if command in ("search", "facet"):
        query = filters(data)
        page = max(0, min(int(data.get("page", 0)), 100_000))
        if command == "facet":
            if not DB.is_file():
                return {"options": [], "more": False}
            key, term = str(data.get("key", ""))[:250], str(data.get("term", ""))[:250]
            options, more = catalog.facet_options(DB, key, term, page, **query)
            return {"options": options, "more": more}
        if data.get("onlyInstalled"):
            if not DB.is_file():
                return {"page": 0, "total": 0, "rows": [], "source": "local"}
            if not any(query[key] for key in ("value", "max_tolerance", "selected", "ranges", "basic_only")):
                rows = existing_rows(query["query"])
                count = len(rows)
                page = min(page, max(0, (count - 1) // catalog.PAGE_SIZE))
                return {"page": page, "total": count, "source": "local",
                        "rows": rows[page * catalog.PAGE_SIZE:(page + 1) * catalog.PAGE_SIZE]}
        sort = data.get("sort", "stock")
        if sort not in ("code", "display_value", "package", "part_class", "stock", "mpn", "unit_price"):
            sort = "stock"
        descending = bool(data.get("descending", True))
        focus_code = str(data.get("focusCode", "")).upper()
        valid_focus = focus_code if catalog.CODE.fullmatch(focus_code) else ""
        live_mode = data.get("liveMode", True) is not False
        live_error = ""

        if live_mode and jlcpcb_live.can_search(sort=sort, focus_code=valid_focus, **query):
            try:
                live_page, live_total, live_rows = jlcpcb_live.search(
                    page=page, sort=(sort, descending), **query,
                )
                _sync_stock_async(live_rows)
                return {
                    "page": live_page,
                    "total": live_total,
                    "source": "live",
                    "rows": [{key: row.get(key) for key in PART_FIELDS} for row in live_rows],
                }
            except (OSError, ValueError, RuntimeError) as error:
                live_error = str(error) or type(error).__name__
                if not DB.is_file():
                    raise RuntimeError(f"JLCPCB live search failed and no local catalog is installed. {live_error}")

        if not DB.is_file():
            return {"page": 0, "total": 0, "rows": [], "source": "local"}

        my_db = None

        def track_db(conn):
            global ACTIVE_SEARCH_DB
            nonlocal my_db
            with SEARCH_LOCK:
                if ACTIVE_SEARCH_DB is not None:
                    try:
                        ACTIVE_SEARCH_DB.interrupt()
                    except sqlite3.Error:
                        pass
                ACTIVE_SEARCH_DB = my_db = conn

        try:
            page, total, rows = catalog.search(
                DB, page=page, sort=(sort, descending),
                focus_code=valid_focus,
                on_connect=track_db, **query,
            )
            source = "local"
            if live_mode and not live_error and not data.get("onlyInstalled") and rows:
                if jlcpcb_live.overlay_live_stock(rows, sort_key=sort, descending=descending):
                    source = "local+live"
                    _sync_stock_async(rows)
            payload = {
                "page": page, "total": total, "source": source,
                "rows": [{key: row.get(key) for key in PART_FIELDS} for row in rows],
            }
            if live_error:
                payload["liveError"] = live_error
            return payload
        except sqlite3.OperationalError as error:
            if "interrupted" in str(error).lower():
                return {"page": 0, "total": 0, "rows": [], "cancelled": True}
            raise
        finally:
            with SEARCH_LOCK:
                global ACTIVE_SEARCH_DB
                if ACTIVE_SEARCH_DB is my_db:
                    ACTIVE_SEARCH_DB = None
    if command == "refresh":
        version = data.get("version")
        if not isinstance(version, str) or not version:
            raise ValueError("Review and confirm the download size to start the catalog refresh.")
        with CHANGE:
            count = catalog.refresh(DB, progress, approved_version=version)
            selected_media.cache_clear()
            jlcpcb_live.clear_cache()
            return count
    code = str(data.get("code", "")).upper()
    if not catalog.CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    if command == "model3d":
        if data.get("installed") is True:
            return altium.preview_model(code)
        return cad_preview.easyeda_model(code)
    if command == "live":
        return catalog.live(code)
    if command == "photos":
        kind = data.get("kind")
        filename = str(data.get("image", ""))[:500]
        if kind == "cad":
            return cad_preview.drawings(code)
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
            part = jlcpcb_live.cached_part(code)
            if part is None and DB.is_file():
                rows = catalog.search(DB, query=code)[2]
                part = rows[0] if rows else None
            if part is None:
                try:
                    part = jlcpcb_live.lookup(code)
                except (OSError, ValueError, RuntimeError):
                    part = None
            if part is None:
                raise RuntimeError("This part was not found in the JLCPCB catalog.")
            added = altium.add_part(part, progress, reimport=data.get("reimport") is True)
            if data.get("placeAfterAdd") is not True:
                return added
            progress(f"{code} · Starting placement in Altium…")
            try:
                return {"message": altium.place_part(code)}
            except (RuntimeError, OSError) as error:
                return {"message": added, "placementError": str(error)}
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
