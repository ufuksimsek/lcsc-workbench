import json
import os
import re
import shutil
import sqlite3
import tempfile
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen

import jlcparts
from numeric_filters import interval, parse_ranges

STOCK_API = "https://pro.easyeda.com/api/components/getSmtPartInfo"
PRODUCT_API = "https://wmsc.lcsc.com/ftps/wm/product/detail?productCode="
PHOTO_HOSTS = {"assets.lcsc.com", "assets.szlcsc.com", "wmsc.lcsc.com"}
CODE = re.compile(r"C[1-9]\d{2,10}", re.I)
VALUES = {
    "Direnç": "Resistance",
    "Kondansatör": "Capacitance",
    "Bobin": "Inductance",
}
FAMILIES = {"Resistors": "Direnç", "Capacitors": "Kondansatör", "Inductors, Coils, Chokes": "Bobin"}
# Keep legacy SQLite family keys so installed catalogs and saved filters continue to work.
FAMILY_LABELS = {**{key: name for name, key in FAMILIES.items()}, "Diğer": "Uncategorized"}
PREFIXES = {"p": 1e-12, "n": 1e-9, "u": 1e-6, "m": 1e-3, "": 1, "k": 1e3, "M": 1e6, "G": 1e9}
PAGE_SIZE = 80
FACET_SIZE = 60
FIELDS = ("package", "part_class", "maker")
FILTER_INDEXES = """
    CREATE INDEX IF NOT EXISTS parts_scope_value
        ON parts(family, subcategory, si_value, package, display_tolerance, stock DESC);
    CREATE INDEX IF NOT EXISTS parts_family_display
        ON parts(family, display_value, stock);
    CREATE INDEX IF NOT EXISTS parts_scope_display
        ON parts(family, subcategory, display_value, stock);
"""
PART_SEARCH_TEXT = """
    concat_ws(' ', p.code, p.mpn, p.maker, p.description, p.package, p.display_value) || ' ' ||
    COALESCE((SELECT group_concat(j.key || ' ' || CAST(j.value AS TEXT), ' ')
              FROM json_each(p.attributes) j WHERE j.type <> 'null'), '')
"""


def _report(notify, text, percent=None):
    try:
        notify(text, percent)
    except TypeError:
        notify(text)


def index_specifications(db, *, notify=None, total=0):
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='part_text_specs'").fetchone():
        return
    db.execute("CREATE VIRTUAL TABLE part_text_specs USING fts5(text, tokenize='trigram', content='')")
    insert = f"INSERT INTO part_text_specs(rowid, text) SELECT p.rowid, {PART_SEARCH_TEXT} FROM parts p"
    if notify is None:
        db.execute(insert)
    else:
        _report(notify, f"Building text search index (0/{total:,} parts)…", 80)
        indexed, previous = 0, 0
        while indexed < total:
            boundary = db.execute("SELECT rowid FROM parts WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET 24999",
                                  (previous,)).fetchone()
            if boundary is None:
                rows = db.execute(insert + " WHERE p.rowid > ? ORDER BY p.rowid", (previous,)).rowcount
            else:
                end = boundary[0]
                rows = db.execute(insert + " WHERE p.rowid > ? AND p.rowid <= ? ORDER BY p.rowid",
                                  (previous, end)).rowcount
                previous = end
            if rows <= 0:
                raise ValueError("Not all catalog parts could be indexed.")
            indexed += rows
            pct = round(80 + (indexed / max(1, total)) * 14, 1)
            _report(notify, f"Building text search index ({indexed:,}/{total:,} parts)…", pct)
    db.execute("DROP TABLE IF EXISTS part_text")


def magnitude(value):
    value = str(value or "").split("@", 1)[0].strip().replace(" ", "").replace(",", ".").replace("µ", "u").replace("μ", "u")
    inline = re.fullmatch(r"(\d+)([RrKkMm])(\d+)", value)
    if inline:
        whole, prefix, fraction = inline.groups()
        prefix = {"R": "", "r": "", "K": "k"}.get(prefix, prefix)
        return float(f"{whole}.{fraction}") * PREFIXES[prefix]
    match = re.fullmatch(r"(\d+(?:\.\d+)?)([pnumkKMG]?)(?:Ω|[Oo][Hh][Mm][Ss]?|[FfHhRr])?", value)
    if match:
        number, prefix = match.groups()
        return float(number) * PREFIXES["k" if prefix == "K" else prefix]
    return None


def tolerance(value):
    match = re.fullmatch(r"(?:±|\+/-)?\s*(\d+(?:[.,]\d+)?)\s*%?", str(value or "").strip())
    return float(match[1].replace(",", ".")) if match else None


def unit_price(raw):
    if not raw:
        return None
    try:
        tiers = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return None
    if not isinstance(tiers, list):
        return None
    parsed = []
    for item in tiers:
        if isinstance(item, dict) and "price" in item:
            qty = item.get("qFrom", item.get("startNumber", 0))
            price = item.get("price")
        elif isinstance(item, (list, tuple)) and len(item) >= 2:
            qty, price = item[0], item[1]
        else:
            continue
        try:
            qty_val, price_val = float(qty or 0), float(price)
        except (ValueError, TypeError):
            continue
        if price_val > 0:
            parsed.append((qty_val, price_val))
    if not parsed:
        return None
    parsed.sort(key=lambda pair: pair[0])
    return parsed[0][1]


def download(url, *, payload=None, limit=8_000_000):
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"User-Agent": "LCSC-Workbench/0.1", "Accept": "application/json, text/csv"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    with urlopen(Request(url, data=body, headers=headers), timeout=12) as response:
        content = response.read(limit + 1)
        if len(content) > limit:
            raise ValueError("The source file is larger than expected.")
        return content


def refresh_plan(database):
    manifest = jlcparts.read_manifest()
    existing = database.stat().st_size if database.is_file() else 0
    gb = 1_000_000_000
    # Allow space for the archive, its extracted database, the replacement and SQLite's temporary work.
    estimate = manifest.compressed_size + manifest.size + max(existing, gb) + gb
    folder = next(parent for parent in database.resolve().parents if parent.is_dir())
    return {"version": manifest.version, "download": manifest.compressed_size,
            "recommendedSpace": ((estimate + gb - 1) // gb) * gb, "freeSpace": shutil.disk_usage(folder).free}


def refresh(database, notify=lambda _message: None, source=None, *, approved_version=None):
    database.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".jlcparts-", dir=database.parent) as folder:
        if source is None:
            source = jlcparts.download(folder, notify, approved_version=approved_version)
        staged = Path(folder) / database.name
        with closing(sqlite3.connect(staged, uri=True)) as db:
            db.execute("ATTACH DATABASE ? AS upstream", (source.resolve().as_uri() + "?mode=ro",))
            db.execute("PRAGMA main.cache_size = -65536")
            db.execute("PRAGMA upstream.cache_size = -65536")
            db.create_function("family_name", 1, lambda key: FAMILIES.get(key, key or "Diğer"), deterministic=True)
            db.create_function("magnitude", 1, magnitude, deterministic=True)
            db.create_function("tolerance_number", 1, tolerance, deterministic=True)
            db.create_function("unit_price", 1, unit_price, deterministic=True)
            _report(notify, "Importing in-stock parts…", 76)
            db.executescript("""
                PRAGMA main.journal_mode=OFF;
                PRAGMA main.synchronous=OFF;
                CREATE TABLE parts (
                    code TEXT PRIMARY KEY, family TEXT, subcategory TEXT, mpn TEXT, package TEXT,
                    maker TEXT, part_class TEXT, display_value TEXT, si_value REAL, display_tolerance TEXT,
                    tolerance REAL, stock INTEGER, price TEXT, unit_price REAL, description TEXT, attributes TEXT,
                    fetched_at INTEGER, image TEXT
                );
                WITH source AS (
                    SELECT j.*, family_name(j.category) AS family, l.image,
                           CASE WHEN json_valid(j.attributes) AND json_type(j.attributes)='object'
                                THEN j.attributes ELSE '{}' END AS specs
                    FROM upstream.jlc_components j LEFT JOIN upstream.lcsc_components l USING(lcsc)
                    WHERE j.present=1 AND j.stock>0
                ), converted AS (
                    SELECT *, CAST(COALESCE(CASE family
                        WHEN 'Direnç' THEN json_extract(specs, '$.Resistance')
                        WHEN 'Kondansatör' THEN json_extract(specs, '$.Capacitance')
                        WHEN 'Bobin' THEN json_extract(specs, '$.Inductance') END, '') AS TEXT) AS part_value,
                        CAST(COALESCE(json_extract(specs, '$.Tolerance'), '') AS TEXT) AS tol
                    FROM source
                )
                INSERT INTO parts(rowid, code, family, subcategory, mpn, package, maker, part_class,
                    display_value, si_value, display_tolerance, tolerance, stock, price, unit_price,
                    description, attributes, fetched_at, image)
                SELECT lcsc, 'C' || lcsc, family, subcategory, mfr, package, manufacturer,
                    CASE WHEN library_type IN ('base','basic') THEN 'Basic'
                         WHEN preferred=1 THEN 'Preferred' ELSE 'Extended' END,
                    part_value, magnitude(part_value), tol, tolerance_number(tol),
                    stock, price, unit_price(price), description, specs, fetched_at, COALESCE(image, '')
                FROM converted;
                CREATE INDEX parts_stock ON parts(stock DESC);
                CREATE INDEX parts_category ON parts(family, subcategory, stock DESC);
                CREATE INDEX parts_family_stock ON parts(family, stock DESC);
                CREATE INDEX parts_value ON parts(si_value);
                CREATE INDEX parts_price ON parts(unit_price);
                CREATE TABLE groups AS SELECT family, subcategory, count(*) AS total
                    FROM parts GROUP BY family, subcategory;
                CREATE TABLE datasheets (lcsc INTEGER PRIMARY KEY, url TEXT NOT NULL);
                INSERT INTO datasheets SELECT lcsc, datasheet FROM upstream.jlc_components
                    WHERE present=1 AND stock>0 AND datasheet<>'';
                CREATE TABLE metadata AS SELECT 'jlcparts' AS source, sum(total) AS total,
                    (SELECT max(fetched_at) FROM parts) AS snapshot FROM groups;
            """)
            db.execute("DETACH DATABASE upstream")
            count = db.execute("SELECT total FROM metadata").fetchone()[0]
            if not count:
                raise ValueError("The JLCParts archive contains no in-stock parts.")
            index_specifications(db, notify=notify, total=count)
            _report(notify, "Building parameter search index…", 95)
            db.executescript("""
                CREATE TABLE param_keys AS
                    SELECT p.family, p.subcategory, j.key FROM parts p, json_each(p.attributes) j
                    WHERE j.type IN ('text','real','integer') AND j.value != ''
                    GROUP BY p.family, p.subcategory, j.key;
            """)
            _report(notify, "Building catalog filter indexes…", 97)
            db.executescript(FILTER_INDEXES)
            db.execute("ANALYZE main")
            db.commit()
            _report(notify, "Checking catalog integrity…", 99)
            if db.execute("PRAGMA main.quick_check").fetchone()[0] != "ok":
                raise ValueError("The new catalog failed SQLite validation.")
        _report(notify, "Opening the verified catalog…", 100)
        publish_catalog(staged, database, notify)
    return count


def publish_catalog(staged, database, notify):
    try:
        os.replace(staged, database)
        return
    except PermissionError:
        if not database.is_file():
            raise
    # Windows can prevent replacing a file even when the open reader holds no SQLite transaction.
    # The backup API copies the verified catalog into the current database in one transaction.
    notify("Updating the open catalog database…")
    busy_until = time.monotonic() + 15

    def check_lock(status, remaining, total):
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) and time.monotonic() >= busy_until:
            raise RuntimeError("The catalog is busy. Try refreshing again after the current search finishes.")

    with closing(sqlite3.connect(staged.resolve().as_uri() + "?mode=ro", uri=True)) as source:
        with closing(sqlite3.connect(database, timeout=2)) as target:
            source.backup(target, pages=256, progress=check_lock, sleep=0.1)


def optimize_filters(database):
    with closing(sqlite3.connect(database, timeout=15)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='groups'").fetchone():
            return
        if db.execute("SELECT count(*) FROM sqlite_master WHERE name IN "
                      "('parts_scope_value','parts_family_display','parts_scope_display')").fetchone()[0] != 3:
            db.executescript(FILTER_INDEXES)
            db.execute("ANALYZE parts")
            db.commit()


def upgrade_search(database):
    with closing(sqlite3.connect(database, timeout=45)) as db:
        tables = {row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('parts', 'part_text_specs')")}
        if tables == {"parts"}:
            with db:
                db.execute("BEGIN IMMEDIATE")
                index_specifications(db)


def upgrade_price(database):
    with closing(sqlite3.connect(database, timeout=30)) as db:
        cols = {row[1] for row in db.execute("PRAGMA table_info(parts)")}
        if not cols or "unit_price" in cols:
            return
        db.create_function("unit_price", 1, unit_price, deterministic=True)
        with db:
            db.execute("ALTER TABLE parts ADD COLUMN unit_price REAL")
            db.execute("UPDATE parts SET unit_price = unit_price(price) WHERE price <> ''")
            db.execute("CREATE INDEX IF NOT EXISTS parts_price ON parts(unit_price)")


def _facet_column(db, key, family):
    if key in FIELDS:
        return key
    # Only the full catalog populates these columns from the corresponding JLC attributes.
    if key != "Tolerance" and key != VALUES.get(family):
        return None
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='groups'").fetchone():
        return None
    return "display_tolerance" if key == "Tolerance" else "display_value"


def _conditions(db, *, query="", family="", subgroup="", value="", max_tolerance="", codes=None,
                selected=None, ranges=None, basic_only=False, ignore=None):
    clauses = ["p.stock > 0"]
    args = []
    if basic_only:
        clauses.append("p.part_class = 'Basic'")
    for field, content in (("family", family), ("subcategory", subgroup)):
        if content:
            clauses.append(f"p.{field} = ?")
            args.append(content)
    if codes is not None:
        clauses.append("p.code IN (SELECT value FROM json_each(?))")
        args.append(json.dumps(codes))
    if value:
        number = magnitude(value)
        if number is None:
            raise ValueError("Enter a value such as 10k, 100nF, or 4.7uH.")
        margin = abs(number) * 1e-9 + 1e-18
        clauses.append("p.si_value BETWEEN ? AND ?")
        args.extend((number - margin, number + margin))
    if max_tolerance:
        number = tolerance(max_tolerance)
        if number is None:
            raise ValueError("Enter a tolerance such as 1, 5, or 10%.")
        clauses.append("p.tolerance <= ?")
        args.append(number)
    fts = db.execute("SELECT 1 FROM sqlite_master WHERE name='part_text_specs'").fetchone() if query else None
    terms = []
    for word in query.split()[:12]:
        if CODE.fullmatch(word):
            clauses.append("p.code = ?")
            args.append(word.upper())
        elif fts and len(word) >= 3:
            terms.append('"' + word.replace('"', '""') + '"')
        else:
            clauses.append(f"instr(lower({PART_SEARCH_TEXT}), lower(?)) > 0")
            args.append(word)
    if terms:
        clauses.append("p.rowid IN (SELECT rowid FROM part_text_specs WHERE part_text_specs MATCH ?)")
        args.append(" AND ".join(terms))
    for key, choices in (selected or {}).items():
        if key == ignore or not choices:
            continue
        column = _facet_column(db, key, family)
        if column:
            clauses.append(f"p.{column} IN (SELECT value FROM json_each(?))")
        else:
            clauses.append("""EXISTS (SELECT 1 FROM json_each(p.attributes)
                              WHERE key=? AND CAST(value AS TEXT) IN (SELECT value FROM json_each(?)))""")
            args.append(key)
        args.append(json.dumps(list(choices), ensure_ascii=False))
    bounds = parse_ranges(ranges or {})
    if bounds:
        db.create_function("facet_limit", 3, lambda unit, raw, side: interval(unit, raw)[side], deterministic=True)
        for key, (unit, minimum, maximum) in bounds.items():
            path = "$." + json.dumps(key, ensure_ascii=False)
            if minimum is not None:
                clauses.append("facet_limit(?, json_extract(p.attributes, ?), 0) >= ?")
                args.extend((unit, path, minimum))
            if maximum is not None:
                clauses.append("facet_limit(?, json_extract(p.attributes, ?), 1) <= ?")
                args.extend((unit, path, maximum))
    return " WHERE " + " AND ".join(clauses), args


def search(database, *, page=0, sort=("stock", True), installed=(), focus_code="", on_connect=None, **filters):
    sort_key, reverse = sort
    direction = "DESC" if reverse else "ASC"
    order = {
        "code": "CAST(substr(p.code, 2) AS INTEGER)", "display_value": "p.si_value", "package": "p.package",
        "part_class": "p.part_class", "stock": "p.stock", "mpn": "p.mpn COLLATE NOCASE",
        "unit_price": "COALESCE(p.unit_price, 1e18)",
        "installed": "p.code IN (SELECT value FROM json_each(?))",
    }[sort_key]
    extra = [json.dumps(list(installed))] if sort_key == "installed" else []
    ordering = f"{order} {direction}, p.rowid"
    with closing(sqlite3.connect(database)) as db:
        if on_connect is not None:
            on_connect(db)
        db.row_factory = sqlite3.Row
        where, args = _conditions(db, **filters)
        total = db.execute("SELECT count(*) FROM parts p" + where, args).fetchone()[0]
        if focus_code and total:
            target = db.execute(
                f"""SELECT position FROM (
                        SELECT p.code, row_number() OVER (ORDER BY {ordering}) AS position
                        FROM parts p {where}
                    ) WHERE code = ?""",
                [*extra, *args, focus_code],
            ).fetchone()
            if target:
                page = (target["position"] - 1) // PAGE_SIZE
        page = min(page, max(0, (total - 1) // PAGE_SIZE))
        rows = db.execute("SELECT p.* FROM parts p" + where +
                          f" ORDER BY {ordering} LIMIT ? OFFSET ?",
                          [*args, *extra, PAGE_SIZE, page * PAGE_SIZE])
        return page, total, [dict(row, specs=json.loads(row["attributes"])) for row in rows]


def facet_options(database, key, term, page, **filters):
    with closing(sqlite3.connect(database)) as db:
        where, args = _conditions(db, ignore=key, **filters)
        column = _facet_column(db, key, filters.get("family", ""))
        if column:
            expr, origin, extra = f"p.{column}", "parts p", []
        else:
            expr, origin, extra = "CAST(j.value AS TEXT)", "parts p, json_each(p.attributes) j", [key]
            where += " AND j.key=? AND j.type IN ('text','real','integer')"
        options = db.execute(
            f"SELECT {expr} AS option, count(*) FROM {origin}" + where +
            f" AND {expr} <> '' AND instr(lower({expr}), lower(?)) > 0"
            " GROUP BY option ORDER BY option COLLATE NOCASE, option LIMIT ? OFFSET ?",
            [*args, *extra, term, FACET_SIZE + 1, page * FACET_SIZE]).fetchall()
    return options[:FACET_SIZE], len(options) > FACET_SIZE


def facet_keys(database, family, subgroup):
    with closing(sqlite3.connect(database)) as db:
        source = "param_keys" if db.execute("SELECT 1 FROM sqlite_master WHERE name='param_keys'").fetchone() else None
        if not family or family == "installed":
            return (*FIELDS, *VALUES.values(), "Tolerance")
        names, args = ["family=?"], [family]
        if subgroup:
            names.append("subcategory=?")
            args.append(subgroup)
        sql = "SELECT DISTINCT key FROM " + (source or "parts, json_each(attributes)")
        return (*FIELDS, *(row[0] for row in db.execute(
            sql + " WHERE " + " AND ".join(names) + " ORDER BY key COLLATE NOCASE", args)))


def is_sample(database):
    with closing(sqlite3.connect(database)) as db:
        return db.execute("SELECT 1 FROM sqlite_master WHERE name='metadata'").fetchone() is not None and bool(
            db.execute("SELECT 1 FROM metadata WHERE source='sample'").fetchone())


def summary(database):
    with closing(sqlite3.connect(database)) as db:
        full = bool(db.execute("SELECT 1 FROM sqlite_master WHERE name='groups'").fetchone())
        count, snapshot = db.execute(
            "SELECT total,snapshot FROM metadata" if full else "SELECT count(*), max(fetched_at) FROM parts WHERE stock>0"
        ).fetchone()
        groups = db.execute("SELECT family, subcategory, total FROM groups" if full else
                            "SELECT family, subcategory, count(*) FROM parts WHERE stock>0 GROUP BY family, subcategory")
        return full, count, datetime.fromtimestamp(snapshot).strftime("%Y-%m-%d") if snapshot else "—", groups.fetchall()


def known_codes(database, codes):
    with closing(sqlite3.connect(database)) as db:
        return {row[0] for row in db.execute(
            "SELECT code FROM parts WHERE stock>0 AND code IN (SELECT value FROM json_each(?))",
            (json.dumps(list(codes)),))}


def live(code):
    if not CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    data = json.loads(download(STOCK_API, payload={"numbers": [code], "path": "1"}, limit=500_000))
    result = next((row for row in data.get("result", []) if row.get("component_code") == code), None)
    if result is None:
        raise RuntimeError("No live JLCPCB listing was found.")
    tiers = sorted(result.get("priceList") or [], key=lambda row: row["startNumber"])
    return {
        "stock": 0 if int(result.get("onSale", 1)) == 0 else int(result.get("stock_num") or 0),
        "tiers": [(int(row["startNumber"]), float(row["price"])) for row in tiers],
        "type": result.get("paste_type", ""),
    }


def datasheet_url(value):
    if not isinstance(value, str) or len(value) > 2400:
        return ""
    value = value.strip()
    try:
        parsed = urlparse(value)
        if (parsed.scheme in ("https", "http") and parsed.username is None and
                parsed.hostname and re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", parsed.hostname) and
                parsed.port in (None, 80, 443)):
            return value
    except ValueError:
        pass
    return ""


def load_datasheets(database, source):
    with closing(sqlite3.connect(database, timeout=15, uri=True)) as db, db:
        db.execute("ATTACH DATABASE ? AS upstream", (source.resolve().as_uri() + "?mode=ro",))
        db.execute("CREATE TABLE IF NOT EXISTS datasheets (lcsc INTEGER PRIMARY KEY, url TEXT NOT NULL)")
        db.execute("""
            INSERT OR IGNORE INTO datasheets
            SELECT j.lcsc, j.datasheet FROM upstream.jlc_components j
            WHERE j.present=1 AND j.stock>0 AND j.datasheet<>'' AND
                  ('C' || j.lcsc) IN (SELECT code FROM parts)
        """)
        return db.execute("SELECT count(*) FROM datasheets").fetchone()[0]


def archived_datasheet(database, code):
    if not CODE.fullmatch(code):
        return ""
    with closing(sqlite3.connect(database)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='datasheets'").fetchone():
            return ""
        row = db.execute("SELECT url FROM datasheets WHERE lcsc=?", (int(code[1:]),)).fetchone()
    return datasheet_url(row[0]) if row else ""


def product_media(code, filename="", archived=""):
    if not CODE.fullmatch(code):
        raise ValueError("Invalid LCSC code.")
    datasheet = ""
    urls = []
    try:
        product = json.loads(download(PRODUCT_API + code, limit=1_500_000)).get("result") or {}
        if product.get("productCode") == code:
            urls = product.get("productImages") or []
            datasheet = datasheet_url(product.get("pdfUrl")) or datasheet_url(product.get("pdfLinkUrl"))
    except (OSError, ValueError):
        if not filename and not archived:
            raise
    verified = []
    for url in urls:
        parsed = urlparse(url)
        if parsed.scheme == "https" and parsed.netloc in PHOTO_HOSTS and url not in verified:
            verified.append(url)
    if not verified and filename:
        verified.append("https://assets.lcsc.com/images/lcsc/900x900/" + quote(filename, safe=""))
    return {"urls": verified, "datasheet": datasheet or archived}


def photos(code, filename=""):
    return product_media(code, filename)["urls"]
