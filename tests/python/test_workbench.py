import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

import altium  # noqa: E402
import cad_preview  # noqa: E402
import catalog  # noqa: E402
import jlcpcb_live  # noqa: E402
import numeric_filters  # noqa: E402
import sample_catalog  # noqa: E402


class NumericFiltersTests(unittest.TestCase):
    def test_unit_normalization_and_resistor_shorthand(self):
        self.assertEqual(numeric_filters.interval("W", "100 mW"), (0.1, 0.1))
        self.assertEqual(numeric_filters.interval("W", "0.1 W"), (0.1, 0.1))
        self.assertEqual(numeric_filters.interval("Ω", "4K7"), (4700.0, 4700.0))
        self.assertEqual(numeric_filters.interval("Ω", "4R7"), (4.7, 4.7))
        self.assertEqual(numeric_filters.interval("Ω", "100mΩ"), (0.1, 0.1))
        self.assertEqual(numeric_filters.interval("mm", "2.54mm"), (2.54, 2.54))
        self.assertEqual(numeric_filters.interval("H", "10uH @ 100kHz"), (1e-5, 1e-5))

    def test_tolerance_and_ranges(self):
        self.assertEqual(numeric_filters.interval("%", "±1%"), (1.0, 1.0))
        self.assertEqual(numeric_filters.interval("%", "-20%~+80%"), (80.0, 80.0))
        parsed = numeric_filters.parse_ranges({"Power(Watts)": ("100 mW", "0.25 W")})
        self.assertEqual(parsed["Power(Watts)"], ("W", 0.1, 0.25))
        with self.assertRaises(ValueError):
            numeric_filters.parse_ranges({"Power(Watts)": ("0.5 W", "100 mW")})


class CatalogTests(unittest.TestCase):
    def test_magnitude_handles_at_frequency_suffix(self):
        self.assertAlmostEqual(catalog.magnitude("10kΩ"), 10_000.0)
        self.assertAlmostEqual(catalog.magnitude("4K7"), 4_700.0)
        self.assertAlmostEqual(catalog.magnitude("10uH @ 100kHz"), 1e-5)
        self.assertIsNone(catalog.magnitude("invalid"))

    def test_datasheet_url_validation(self):
        self.assertEqual(
            catalog.datasheet_url("https://datasheet.lcsc.com/test.pdf"),
            "https://datasheet.lcsc.com/test.pdf",
        )
        self.assertEqual(catalog.datasheet_url("javascript:alert(1)"), "")
        self.assertEqual(catalog.datasheet_url("https://user:pass@example.com/a.pdf"), "")
        self.assertEqual(catalog.datasheet_url("https://example.com:8443/a.pdf"), "")

    def test_sample_catalog_build_and_search(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "catalog.sqlite"
            count = sample_catalog.build_sample(db)
            self.assertEqual(count, 3)
            self.assertTrue(catalog.is_sample(db))

            _, total, rows = catalog.search(db, query="C25804")
            self.assertEqual(total, 1)
            self.assertEqual(rows[0]["mpn"], "0603WAF1002T5E")

            _, total_spec, rows_spec = catalog.search(db, query="Cortex")
            self.assertEqual(total_spec, 1)
            self.assertEqual(rows_spec[0]["code"], "C2040")

            _, total_range, rows_range = catalog.search(
                db, family="Direnç", ranges={"Power(Watts)": ("0.05 W", "200 mW")}
            )
            self.assertEqual(total_range, 1)
            self.assertEqual(rows_range[0]["code"], "C25804")

            # Verify unit_price parsing and Price ascending sort
            self.assertAlmostEqual(catalog.unit_price('[{"qFrom":10,"price":0.02},{"qFrom":1,"price":0.05}]'), 0.05)
            self.assertAlmostEqual(catalog.unit_price([[1, 0.12], [10, 0.09]]), 0.12)
            self.assertIsNone(catalog.unit_price(""))
            _, _, by_price = catalog.search(db, sort=("unit_price", False))
            self.assertEqual([r["code"] for r in by_price], ["C25804", "C2040", "C655266"])


class CadPreviewSanitizerTests(unittest.TestCase):
    def test_accepts_safe_svg_and_rejects_unsafe_svg(self):
        safe = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="10" height="10"/></svg>'
        encoded = cad_preview.drawing_image(safe)
        self.assertIsNotNone(encoded)
        self.assertTrue(encoded.startswith("data:image/svg+xml;base64,"))

        with_script = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>'
        with_fo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><foreignObject/></svg>'
        with_dtd = '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'
        self.assertIsNone(cad_preview.drawing_image(with_script))
        self.assertIsNone(cad_preview.drawing_image(with_fo))
        self.assertIsNone(cad_preview.drawing_image(with_dtd))

    def test_multipart_symbol_drawings_collect_doctype_2_and_6(self):
        svg_a = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="4" height="4"/></svg>'
        svg_b = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3"/></svg>'
        svg_fp = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="10" height="10"/></svg>'
        fake_payload = __import__("json").dumps({
            "success": True,
            "result": [
                {"docType": 2, "svg": svg_a},
                {"docType": 6, "svg": svg_b},
                {"docType": 4, "svg": svg_fp},
            ],
        }).encode("utf-8")
        orig_download = catalog.download
        cad_preview.drawings.cache_clear()
        try:
            catalog.download = lambda *args, **kwargs: fake_payload
            result = cad_preview.drawings("C7953")
            self.assertEqual(len(result["symbols"]), 2)
            self.assertEqual(result["symbol"], result["symbols"][0])
            self.assertIsNotNone(result["footprint"])
        finally:
            catalog.download = orig_download
            cad_preview.drawings.cache_clear()


class PassiveFootprintRoutingTests(unittest.TestCase):
    def test_supported_chip_passives_resolve_bundled_footprints(self):
        old_default = altium.DEFAULT_FOOTPRINTS
        old_settings = altium.SETTINGS_FILE
        try:
            altium.DEFAULT_FOOTPRINTS = ROOT / "footprints"
            altium.SETTINGS_FILE = ROOT / "nonexistent-settings-for-test.ini"

            res = {"family": "Direnç", "subcategory": "Chip Resistor - Surface Mount", "package": "0603"}
            lib, model = altium.standard_footprint(res)
            self.assertEqual(model, "RES 0603_1608")
            self.assertTrue(lib.is_file())

            cap = {"family": "Kondansatör", "subcategory": "Multilayer Ceramic Capacitors MLCC - SMD/SMT", "package": "0402"}
            lib, model = altium.standard_footprint(cap)
            self.assertEqual(model, "CAP 0402_1005")
            self.assertTrue(lib.is_file())
        finally:
            altium.DEFAULT_FOOTPRINTS = old_default
            altium.SETTINGS_FILE = old_settings

    def test_inductors_and_non_standard_passives_fall_back_to_easyeda(self):
        inductor = {"family": "Bobin", "subcategory": "Inductors (SMD)", "package": "0603"}
        electrolytic = {"family": "Kondansatör", "subcategory": "Aluminum Electrolytic Capacitors - SMD", "package": "6.3x5.4mm"}
        unusual_size = {"family": "Direnç", "subcategory": "Chip Resistor - Surface Mount", "package": "2010"}
        self.assertIsNone(altium.standard_footprint(inductor))
        self.assertIsNone(altium.standard_footprint(electrolytic))
        self.assertIsNone(altium.standard_footprint(unusual_size))


class CategoryNormalizationTests(unittest.TestCase):
    def test_upgrade_categories_recovers_global_sourcing_uncategorized_and_merges_aliases(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "catalog.sqlite"
            rows = [
                # Existing canonical seed rows
                (100, "C100", "Data Acquisition", "Digital Potentiometers", "MCP41010", "SOIC-8", "Microchip", "Extended", "", None, "", None, 500, "[]", None, "10k Digital Potentiometers ROHS", "{}", 1, ""),
                (101, "C101", "Data Acquisition", "Digital Potentiometers", "AD5245", "SOT-23-8", "ADI", "Extended", "", None, "", None, 400, "[]", None, "10k Digital Potentiometers ROHS", "{}", 1, ""),
                (102, "C102", "Direnç", "Chip Resistor - Surface Mount", "RC0402", "0402", "Yageo", "Basic", "10kΩ", 10000.0, "±1%", 1.0, 9000, "[]", None, "10kΩ 0402 Chip Resistor - Surface Mount ROHS", '{"Resistance":"10kΩ"}', 1, ""),
                (103, "C103", "Power Management (PMIC)", "DC-DC Converters", "TPS5430", "SOIC-8", "TI", "Extended", "", None, "", None, 300, "[]", None, "DC-DC Converters ROHS", "{}", 1, ""),
                # Legacy duplicate family split
                (104, "C104", "ADC/DAC/Data Conversion", "Digital Potentiometers", "X9C103", "SOIC-8", "Renesas", "Extended", "", None, "", None, 250, "[]", None, "Digital Potentiometers ROHS", "{}", 1, ""),
                (105, "C105", "Power Supply Chip", "DC-DC Converters", "MP1584", "SOIC-8", "MPS", "Extended", "", None, "", None, 800, "[]", None, "DC-DC Converters ROHS", "{}", 1, ""),
                # Mixed legacy family split
                (106, "C106", "Optocoupler/LED/Digital Tube/Photoelectric Device", "Optocouplers - Phototransistor Output", "PC817", "SOP-4", "Sharp", "Basic", "", None, "", None, 1200, "[]", None, "Optocouplers ROHS", "{}", 1, ""),
                # Global Sourcing Parts -> recovered via description suffix (like C16076290 NCD2100MTR)
                (16076290, "C16076290", "Global Sourcing Parts", "Global Sourcing Parts", "NCD2100MTR", "DFN-6(2X2)", "", "Extended", "", None, "", None, 2434, "[]", None, "Non-volatile storage DFN-6(2X2) Digital Potentiometers ROHS", '{"Features":"Non-volatile storage"}', 1, ""),
                # Uncategorized (Diğer) with description -> recovered into Direnç + backfills Resistance value
                (22369186, "C22369186", "Diğer", "", "RCA02100KJLF", "0402", "", "Extended", "", None, "", None, 10000, "[]", None, "100kΩ 0402 Chip Resistor - Surface Mount ROHS", '{"Resistance":"100kΩ","Power(Watts)":"62.5mW"}', 1, ""),
                # Uncategorized (Diğer) with empty description -> recovered via attributes
                (49286685, "C49286685", "Diğer", "", "RCT06100RJLF", "1206", "", "Extended", "", None, "", None, 5000, "[]", None, "", '{"Resistance":"100Ω","Power(Watts)":"250mW","Type":"Thick Film Resistor"}', 1, ""),
                (42413865, "C42413865", "Diğer", "", "H5VND5U", "SOD-523", "", "Extended", "", None, "", None, 3000, "[]", None, "", '{"Clamping Voltage":"9V","Type":"ESD"}', 1, ""),
            ]
            with closing(sqlite3.connect(db_path)) as db, db:
                db.executescript("""
                    CREATE TABLE parts (
                        code TEXT PRIMARY KEY, family TEXT, subcategory TEXT, mpn TEXT, package TEXT,
                        maker TEXT, part_class TEXT, display_value TEXT, si_value REAL, display_tolerance TEXT,
                        tolerance REAL, stock INTEGER, price TEXT, unit_price REAL, description TEXT, attributes TEXT,
                        fetched_at INTEGER, image TEXT
                    );
                """)
                db.executemany(
                    "INSERT INTO parts(rowid, code, family, subcategory, mpn, package, maker, part_class, "
                    "display_value, si_value, display_tolerance, tolerance, stock, price, unit_price, "
                    "description, attributes, fetched_at, image) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    rows,
                )
                db.executescript("""
                    CREATE TABLE groups AS SELECT family, subcategory, count(*) AS total FROM parts GROUP BY family, subcategory;
                    CREATE TABLE param_keys AS
                        SELECT p.family, p.subcategory, j.key FROM parts p, json_each(p.attributes) j
                        WHERE j.type IN ('text','real','integer') AND j.value != ''
                        GROUP BY p.family, p.subcategory, j.key;
                    CREATE TABLE metadata AS SELECT 'jlcparts' AS source, sum(total) AS total, 1 AS snapshot FROM groups;
                """)

            catalog.upgrade_categories(db_path)

            # C16076290 and legacy C104 now appear under Data Acquisition / Digital Potentiometers
            _, total_dp, dp_rows = catalog.search(db_path, family="Data Acquisition", subgroup="Digital Potentiometers")
            self.assertEqual(total_dp, 4)
            self.assertIn("C16076290", {r["code"] for r in dp_rows})
            self.assertIn("C104", {r["code"] for r in dp_rows})

            # Power Supply Chip merged into Power Management (PMIC)
            _, total_pmic, pmic_rows = catalog.search(db_path, family="Power Management (PMIC)", subgroup="DC-DC Converters")
            self.assertEqual(total_pmic, 2)
            self.assertIn("C105", {r["code"] for r in pmic_rows})

            # Mixed legacy optocoupler routed to Optoisolators
            _, total_opto, opto_rows = catalog.search(
                db_path, family="Optoisolators", subgroup="Transistor, Photovoltaic Output Optoisolators"
            )
            self.assertEqual(total_opto, 1)
            self.assertEqual(opto_rows[0]["code"], "C106")

            # Uncategorized resistors recovered into Direnç with value filter working
            _, total_res, res_rows = catalog.search(db_path, family="Direnç", subgroup="Chip Resistor - Surface Mount")
            self.assertEqual(total_res, 3)
            by_code = {r["code"]: r for r in res_rows}
            self.assertEqual(by_code["C22369186"]["display_value"], "100kΩ")
            self.assertAlmostEqual(by_code["C22369186"]["si_value"], 100_000.0)
            self.assertEqual(by_code["C49286685"]["display_value"], "100Ω")
            self.assertAlmostEqual(by_code["C49286685"]["si_value"], 100.0)

            # Value range query finds recovered 100k resistor
            _, total_100k, rows_100k = catalog.search(db_path, family="Direnç", value="100k")
            self.assertEqual(total_100k, 1)
            self.assertEqual(rows_100k[0]["code"], "C22369186")

            # Empty-description ESD diode recovered via attributes
            _, total_esd, esd_rows = catalog.search(db_path, family="Circuit Protection", subgroup="ESD Protection Devices")
            self.assertEqual(total_esd, 1)
            self.assertEqual(esd_rows[0]["code"], "C42413865")

            # groups and param_keys were rebuilt; second call is idempotent
            _, total_sum, _, groups = catalog.summary(db_path)
            self.assertEqual(total_sum, len(rows))
            self.assertNotIn("Global Sourcing Parts", {g[0] for g in groups})
            self.assertNotIn("ADC/DAC/Data Conversion", {g[0] for g in groups})
            self.assertIn("Resistance", catalog.facet_keys(db_path, "Direnç", "Chip Resistor - Surface Mount"))
            catalog.upgrade_categories(db_path)


class LiveJlcpcbTests(unittest.TestCase):
    def test_can_search_routing_and_payload_mapping(self):
        self.assertTrue(jlcpcb_live.can_search(family="Direnç", subgroup="Chip Resistor - Surface Mount", sort="stock"))
        self.assertTrue(jlcpcb_live.can_search(family="Power Management (PMIC)", selected={"package": ("SOT-23-5",), "maker": ("TI",)}, sort="unit_price"))
        self.assertFalse(jlcpcb_live.can_search(family="Direnç", value="10k", sort="stock"))
        self.assertFalse(jlcpcb_live.can_search(family="Direnç", ranges={"Power(Watts)": ("100mW", "250mW")}, sort="stock"))
        self.assertFalse(jlcpcb_live.can_search(family="Direnç", selected={"Voltage Rating": ("50V",)}, sort="stock"))
        self.assertFalse(jlcpcb_live.can_search(family="Diğer", sort="stock"))
        self.assertFalse(jlcpcb_live.can_search(codes=["C25804"], sort="stock"))
        self.assertFalse(jlcpcb_live.can_search(sort="mpn"))

        payload = jlcpcb_live._build_payload(
            page=1, sort=("stock", True), query="TP4054", family="Direnç",
            subgroup="Chip Resistor - Surface Mount", basic_only=True,
            selected={"package": ("0603",), "maker": ("UNI-ROYAL",)},
        )
        self.assertEqual(payload["currentPage"], 2)
        self.assertEqual(payload["firstSortName"], "Resistors")
        self.assertEqual(payload["secondSortName"], "Chip Resistor - Surface Mount")
        self.assertEqual(payload["componentLibraryType"], "base")
        self.assertEqual(payload["componentSpecificationList"], ["0603"])
        self.assertEqual(payload["componentBrandList"], ["UNI-ROYAL"])
        self.assertEqual(payload["sortMode"], "STOCK_SORT")
        self.assertEqual(payload["sortASC"], "DESC")

    def test_parse_item_swapped_categories_and_batch_stock_overlay(self):
        jlcpcb_live.clear_cache()
        parsed = jlcpcb_live._parse_item({
            "componentCode": "C5381776",
            "componentModelEn": "TP4054",
            "componentBrandEn": "JSMSEMI",
            "componentSpecificationEn": "SOT-23-5",
            "componentLibraryType": "expand",
            "preferredComponentFlag": False,
            "secondSortName": "Power Management (PMIC)",
            "firstSortName": "Battery Management",
            "stockCount": 287553,
            "initialPrice": 0.0215,
            "describe": "Charging IC SOT-23-5",
            "attributes": [
                {"attribute_name_en": "Number of Cells", "attribute_value_name": "1"},
                {"attribute_name_en": "Interface", "attribute_value_name": "-"},
            ],
            "dataManualUrl": "https://wmsc.lcsc.com/test.pdf",
        })
        self.assertEqual(parsed["code"], "C5381776")
        self.assertEqual(parsed["family"], "Power Management (PMIC)")
        self.assertEqual(parsed["subcategory"], "Battery Management")
        self.assertEqual(parsed["stock"], 287553)
        self.assertEqual(parsed["specs"], {"Number of Cells": "1"})
        self.assertEqual(jlcpcb_live.cached_datasheet("C5381776"), "https://wmsc.lcsc.com/test.pdf")

        # Test batch live stock overlay re-sorts by fresh stock
        orig_download = catalog.download
        try:
            catalog.download = lambda *args, **kwargs: json.dumps({
                "success": True,
                "result": [
                    {"component_code": "C1001", "onSale": 1, "stock_num": 50, "priceList": [{"startNumber": 1, "price": 0.1}]},
                    {"component_code": "C1002", "onSale": 1, "stock_num": 5000, "priceList": [{"startNumber": 1, "price": 0.05}]},
                ],
            }).encode("utf-8")
            rows = [{"code": "C1001", "stock": 999, "unit_price": 0.2}, {"code": "C1002", "stock": 10, "unit_price": 0.2}]
            ok = jlcpcb_live.overlay_live_stock(rows, sort_key="stock", descending=True)
            self.assertTrue(ok)
            self.assertEqual([r["code"] for r in rows], ["C1002", "C1001"])
            self.assertEqual([r["stock"] for r in rows], [5000, 50])
            self.assertAlmostEqual(rows[0]["unit_price"], 0.05)
        finally:
            catalog.download = orig_download
            jlcpcb_live.clear_cache()


if __name__ == "__main__":
    unittest.main()
