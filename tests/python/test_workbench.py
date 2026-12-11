import base64
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

import altium  # noqa: E402
import cad_preview  # noqa: E402
import catalog  # noqa: E402
import jlcpcb_live  # noqa: E402
import jlcpcb_rules  # noqa: E402
import jlcpcb_stackup  # noqa: E402
import panel_backend  # noqa: E402


class CatalogTests(unittest.TestCase):
    def test_magnitude_and_tolerance_parsing(self):
        self.assertAlmostEqual(catalog.magnitude("10kΩ"), 10_000.0)
        self.assertAlmostEqual(catalog.magnitude("4K7"), 4_700.0)
        self.assertAlmostEqual(catalog.magnitude("4R7"), 4.7)
        self.assertAlmostEqual(catalog.magnitude("10uH @ 100kHz"), 1e-5)
        self.assertIsNone(catalog.magnitude("invalid"))
        self.assertAlmostEqual(catalog.tolerance("±1%"), 1.0)
        self.assertAlmostEqual(catalog.tolerance("5%"), 5.0)
        self.assertIsNone(catalog.tolerance("invalid"))

    def test_datasheet_url_validation(self):
        self.assertEqual(
            catalog.datasheet_url("https://datasheet.lcsc.com/test.pdf"),
            "https://datasheet.lcsc.com/test.pdf",
        )
        self.assertEqual(catalog.datasheet_url("javascript:alert(1)"), "")
        self.assertEqual(catalog.datasheet_url("https://user:pass@example.com/a.pdf"), "")
        self.assertEqual(catalog.datasheet_url("https://example.com:8443/a.pdf"), "")

    def test_bundled_categories_taxonomy_loads(self):
        groups = catalog.load_categories()
        self.assertGreater(len(groups), 500)
        families = {g[0] for g in groups}
        self.assertIn("Direnç", families)
        self.assertIn("Kondansatör", families)
        self.assertIn("Power Management (PMIC)", families)
        self.assertNotIn("Diğer", families)
        self.assertNotIn("Global Sourcing Parts", families)


class LiveJlcpcbTests(unittest.TestCase):
    def test_payload_mapping_and_sort_directions(self):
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

        price_asc = jlcpcb_live._build_payload(page=0, sort=("unit_price", False), in_stock_only=False)
        self.assertEqual(price_asc["sortMode"], "PRICE_SORT")
        self.assertEqual(price_asc["sortASC"], "ASC")
        self.assertIs(price_asc["stockFlag"], False)
        self.assertIs(payload["stockFlag"], True)

    def test_parse_item_swapped_categories_and_batch_stock_overlay(self):
        jlcpcb_live.clear_all_caches()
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
            jlcpcb_live.clear_all_caches()

    def test_attribute_filters_ranking_and_natural_sort(self):
        payload = jlcpcb_live._build_payload(
            family="Resistors",
            subgroup="Chip Resistor - Surface Mount",
            selected={"package": ("0603",), "Resistance": ("10kΩ", "1kΩ"), "Tolerance": ("±1%",)},
        )
        self.assertEqual(payload["componentSpecificationList"], ["0603"])
        self.assertEqual(
            payload["componentAttributeList"],
            [{"Resistance": ["10kΩ", "1kΩ"]}, {"Tolerance": ["±1%"]}],
        )

        rows = [
            {"package": "0603", "specs": {"Resistance": "10kΩ", "Tolerance": "±1%", "Power(Watts)": "100mW", "Operating Temperature": "-55℃~+155℃", "Type": "Thick Film"}},
            {"package": "0402", "specs": {"Resistance": "1kΩ", "Tolerance": "±5%", "Power(Watts)": "62.5mW", "Operating Temperature": "-55℃~+125℃", "Type": "Thick Film"}},
            {"package": "0805", "specs": {"Resistance": "100Ω", "Tolerance": "±1%", "Power(Watts)": "125mW", "Operating Temperature": "-55℃~+155℃", "Type": "Thick Film"}},
        ]
        rec, all_attrs = jlcpcb_live._rank_attributes(rows)
        rec_keys = [k for k, _ in rec]
        self.assertEqual(rec_keys[:4], ["package", "Resistance", "Tolerance", "Power(Watts)"])
        self.assertNotIn("Type", rec_keys)
        self.assertNotIn("Operating Temperature", rec_keys)
        self.assertIn("Operating Temperature", all_attrs)

        ordered = jlcpcb_live._sort_facet_options("Resistance", {"10kΩ": 5, "100Ω": 1, "1kΩ": 9, "10Ω": 2})
        self.assertEqual([v for v, _ in ordered], ["10Ω", "100Ω", "1kΩ", "10kΩ"])

    def test_live_focus_code_binary_search_and_cancellation(self):
        jlcpcb_live.clear_all_caches()
        orig_post = jlcpcb_live._post_json
        all_items = []
        for idx in range(400):
            code = "C5144850" if idx == 280 else f"C{10000 + idx}"
            all_items.append({
                "componentCode": code,
                "componentModelEn": "STBC02AJR" if code == "C5144850" else f"M{idx}",
                "componentBrandEn": "ST" if idx % 2 == 0 else "TI",
                "componentSpecificationEn": "QFN" if idx % 3 == 0 else "SOT-23-5",
                "componentLibraryType": "expand",
                "secondSortName": "Power Management (PMIC)",
                "firstSortName": "Battery Management",
                "stockCount": 420 - idx,
                "initialPrice": 1.0,
            })
        try:
            def fake_post(url, payload, **kwargs):
                if payload.get("keyword") == "C5144850":
                    return {"code": 200, "data": {"componentPageInfo": {"total": 1, "list": [all_items[280]]}}}
                cp = payload["currentPage"]
                start = (cp - 1) * catalog.PAGE_SIZE
                return {"code": 200, "data": {"componentPageInfo": {"total": 400, "list": all_items[start:start + catalog.PAGE_SIZE]}}}

            jlcpcb_live._post_json = fake_post
            found_page, total, rows = jlcpcb_live.search(
                page=0, sort=("stock", True),
                family="Power Management (PMIC)", subgroup="Battery Management",
                focus_code="C5144850",
            )
            self.assertEqual(found_page, 3)
            self.assertEqual(total, 400)
            self.assertIn("C5144850", {r["code"] for r in rows})

            # Live facet options return packages and brands from sampled live pages
            pkg_opts, _ = jlcpcb_live.facet_options("package", "", 0, family="Power Management (PMIC)", subgroup="Battery Management")
            self.assertEqual({opt for opt, _ in pkg_opts}, {"QFN", "SOT-23-5"})
            cls_opts, _ = jlcpcb_live.facet_options("part_class", "bas", 0)
            self.assertEqual([opt for opt, _ in cls_opts], ["Basic"])

            with self.assertRaises(jlcpcb_live.SearchCancelled):
                jlcpcb_live.search(
                    page=0, sort=("stock", True),
                    family="Power Management (PMIC)", subgroup="Battery Management",
                    is_cancelled=lambda: True,
                )
        finally:
            jlcpcb_live._post_json = orig_post
            jlcpcb_live.clear_all_caches()

    def test_disk_cache_and_favorites_roundtrip(self):
        jlcpcb_live.clear_all_caches()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = Path(tmp) / "parts_cache.json"
            jlcpcb_live._remember_part({
                "code": "C5381776", "family": "Power Management (PMIC)", "subcategory": "Battery Management",
                "mpn": "TP4054", "maker": "JSMSEMI", "package": "SOT-23-5",
                "part_class": "Extended", "display_value": "", "display_tolerance": "",
                "stock": 287553, "unit_price": 0.0215, "description": "Charging IC",
                "specs": {}, "image": "", "datasheet": "",
            })
            jlcpcb_live.save_disk_cache(cache_path, ["C5381776"])
            jlcpcb_live.clear_all_caches()
            self.assertIsNone(jlcpcb_live.cached_part("C5381776"))
            jlcpcb_live.load_disk_cache(cache_path)
            loaded = jlcpcb_live.cached_part("C5381776")
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded["mpn"], "TP4054")

            orig_overlay = jlcpcb_live.overlay_live_stock
            orig_persist = panel_backend._persist_cache_async
            try:
                jlcpcb_live.overlay_live_stock = lambda rows, **kw: True
                panel_backend._persist_cache_async = lambda codes=None: None
                res = panel_backend.favorite_rows(["C5381776"], "TP4054", sort="stock", descending=True, page=0)
                self.assertEqual(res["total"], 1)
                self.assertEqual(res["rows"][0]["code"], "C5381776")
            finally:
                jlcpcb_live.overlay_live_stock = orig_overlay
                panel_backend._persist_cache_async = orig_persist
                jlcpcb_live.clear_all_caches()

    def test_wildcard_matching_and_mpn_sort(self):
        stm = {"code": "C730167", "mpn": "STM32H735ZGT6", "maker": "ST", "package": "LQFP-144",
               "description": "550MHz ARM Cortex-M7 MCU", "specs": {"CPU Core": "ARM Cortex-M7"}}
        gd = {"code": "C174274", "mpn": "GD32F450ZGT6", "maker": "GigaDevice", "package": "LQFP-144",
              "description": "200MHz ARM Cortex-M4 MCU", "specs": {"CPU Core": "ARM Cortex-M4"}}
        # Trailing * (starts with)
        self.assertTrue(jlcpcb_live.matches_query(stm, "STM32*"))
        self.assertFalse(jlcpcb_live.matches_query(gd, "STM32*"))
        self.assertFalse(jlcpcb_live.matches_query(stm, "ZGT6*"))
        # Leading * (ends with)
        self.assertTrue(jlcpcb_live.matches_query(stm, "*ZGT6"))
        self.assertTrue(jlcpcb_live.matches_query(gd, "*ZGT6"))
        self.assertFalse(jlcpcb_live.matches_query(stm, "*H735"))
        # Both *term* (contains)
        self.assertTrue(jlcpcb_live.matches_query(stm, "*H735*"))
        self.assertFalse(jlcpcb_live.matches_query(gd, "*H735*"))
        # Middle * (prefix + suffix)
        self.assertTrue(jlcpcb_live.matches_query(stm, "STM32*ZGT6"))
        self.assertFalse(jlcpcb_live.matches_query(gd, "STM32*ZGT6"))
        # LCSC code wildcard
        self.assertTrue(jlcpcb_live.matches_query(stm, "C730*"))
        self.assertTrue(jlcpcb_live.matches_query(stm, "*0167"))
        # Anchored prefix wildcard must NOT match a different MPN that merely mentions the prefix in description
        ht = {"code": "C999999", "mpn": "HT24LC64", "maker": "Holtek", "package": "SOP-8",
              "description": "24LC64 compatible I2C EEPROM", "specs": {"Series": "24LC"}}
        self.assertFalse(jlcpcb_live.matches_query(ht, "24LC*"))
        self.assertTrue(jlcpcb_live.matches_query(ht, "*24LC*"))
        self.assertTrue(jlcpcb_live.matches_query(ht, "24LC"))

        # MPN sort payload mapping
        asc = jlcpcb_live._build_payload(sort=("mpn", False))
        desc = jlcpcb_live._build_payload(sort=("mpn", True))
        self.assertEqual((asc["sortMode"], asc["sortASC"]), ("MODEL_SORT", "ASC"))
        self.assertEqual((desc["sortMode"], desc["sortASC"]), ("MODEL_SORT", "DESC"))

        rows = [stm, gd]
        panel_backend._sort_rows(rows, "mpn", False)
        self.assertEqual([r["mpn"] for r in rows], ["GD32F450ZGT6", "STM32H735ZGT6"])
        panel_backend._sort_rows(rows, "mpn", True)
        self.assertEqual([r["mpn"] for r in rows], ["STM32H735ZGT6", "GD32F450ZGT6"])

        # LCSC.IntLib category summary & filtering
        orig_installed = altium.installed
        orig_lookup_many = jlcpcb_live.lookup_many
        orig_persist = panel_backend._persist_cache_async
        try:
            altium.installed = lambda: {
                "C730167": {"name": "STM32H735ZGT6__C730167"},
                "C23164": {"name": "0603WAF470KT5E__C23164"},
                "C191859": {"name": "RVT1V101M0607__C191859"},
            }
            jlcpcb_live.lookup_many = lambda codes: {
                "C730167": {**stm, "family": "Embedded Processors & Controllers", "subcategory": "Microcontrollers"},
                "C23164": {"code": "C23164", "mpn": "0603WAF470KT5E", "family": "Direnç", "subcategory": "Chip Resistor - Surface Mount", "stock": 1000, "specs": {}},
                "C191859": {"code": "C191859", "mpn": "RVT1V101M0607", "family": "Kondansatör", "subcategory": "Aluminum Electrolytic Capacitors - SMD", "stock": 500, "specs": {}},
            }
            panel_backend._persist_cache_async = lambda codes=None: None
            all_rows, cats = panel_backend.existing_rows()
            self.assertEqual(len(all_rows), 3)
            self.assertEqual(len(cats), 3)
            res_rows, _ = panel_backend.existing_rows("", family="Direnç")
            self.assertEqual([r["code"] for r in res_rows], ["C23164"])
            mcu_rows, _ = panel_backend.existing_rows("STM32*", family="Embedded Processors & Controllers", subgroup="Microcontrollers")
            self.assertEqual([r["code"] for r in mcu_rows], ["C730167"])
        finally:
            altium.installed = orig_installed
            jlcpcb_live.lookup_many = orig_lookup_many
            panel_backend._persist_cache_async = orig_persist


class CadPreviewSanitizerTests(unittest.TestCase):
    def test_accepts_safe_svg_and_rejects_unsafe_svg(self):
        safe = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="10" height="10"/></svg>'
        encoded = cad_preview.drawing_image(safe)
        self.assertIsNotNone(encoded)
        self.assertTrue(encoded.startswith("data:image/svg+xml;base64,"))

        with_script = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><script>alert(1)</script></svg>'
        with_fo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><foreignObject/></svg>'
        with_dtd = '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"/>'
        self.assertIsNone(cad_preview.drawing_image(with_script))
        self.assertIsNone(cad_preview.drawing_image(with_fo))
        self.assertIsNone(cad_preview.drawing_image(with_dtd))

    def test_multipart_symbol_drawings_collect_doctype_2_and_6(self):
        svg_a = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="4" height="4"/></svg>'
        svg_b = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3"/></svg>'
        svg_fp = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="10" height="10"/></svg>'
        fake_payload = json.dumps({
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

    def test_extract_easyeda_footprint_and_transform(self):
        data = {
            "head": {"x": 4000, "y": 3000},
            "shape": [
                "PAD~RECT~4010~2990~4~6~1~~1~0~~90~p1~0~~Y",
                "PAD~ELLIPSE~3990~3000~7.0866~7.0866~11~~2~2.3622~~0~p2~0~~Y",
                "HOLE~4000~3010~2~h1~0",
                "TRACK~0.6~3~~3995 2995 4005 2995~t1~0",
                "CIRCLE~4000~3000~5~0.6~3~c1~0",
            ],
        }
        fp = cad_preview.extract_easyeda_footprint(data)
        self.assertIsNotNone(fp)
        self.assertEqual(len(fp["pads"]), 2)
        smd, th = fp["pads"]
        self.assertEqual(smd["layer"], "top")
        self.assertAlmostEqual(smd["x"], 2.54, places=3)
        self.assertAlmostEqual(smd["y"], 2.54, places=3)
        self.assertAlmostEqual(smd["rot"], 90.0)
        self.assertEqual(th["layer"], "multi")
        self.assertAlmostEqual(th["hole"], 1.2, places=2)
        self.assertEqual(len(fp["holes"]), 1)
        self.assertAlmostEqual(fp["holes"][0]["d"], 1.016, places=3)
        self.assertEqual(len(fp["tracks"]), 1)
        self.assertEqual(len(fp["arcs"]), 1)

        # Stale c_origin should be ignored when childNodes outline provides true center
        node = {
            "attrs": {"c_origin": "608,-320", "c_rotation": "0,0,270", "z": "-11.811"},
            "childNodes": [{"attrs": {"points": "3995 2995 4005 3005"}}],
        }
        rot, trans = cad_preview._easyeda_model_transform(node, data, fp)
        self.assertEqual(rot, [0.0, 0.0, 270.0])
        self.assertAlmostEqual(trans[0], 0.0, places=3)
        self.assertAlmostEqual(trans[1], 0.0, places=3)
        self.assertAlmostEqual(trans[2], -3.0, places=2)

    def test_detailed_footprint_svg_renders_altium_layers(self):
        import base64

        sample_fp_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="3980 2980 40 40">'
            '<g c_origin="4000,3000" c_para="pre`IC?`package`SOIC-8`">'
            '<g c_partid="part_pad" c_origin="3992,2995" layerid="1" number="1" c_rotation="0" c_width="4" c_height="2" c_shape="RECT" plated="Y">'
            '<circle c_padhole="1" cx="3992" cy="2995" r="0"/></g>'
            '<g c_partid="part_pad" c_origin="3992,3005" layerid="1" number="2" c_rotation="0" c_width="4" c_height="2" c_shape="RECT" plated="Y">'
            '<circle c_padhole="1" cx="3992" cy="3005" r="0"/></g>'
            '<g c_partid="part_pad" c_origin="4008,2995" layerid="1" number="3" c_rotation="0" c_width="4" c_height="2" c_shape="RECT" plated="Y">'
            '<circle c_padhole="1" cx="4008" cy="2995" r="0"/></g>'
            '<polyline points="3996 2992 4004 2992 4004 3008 3996 3008 3996 2992" stroke-width="0.6" layerid="3"/>'
            '</g></svg>'
        )
        self.assertEqual(cad_preview._designator_from_svg(sample_fp_svg), "IC?")
        fp = cad_preview.extract_footprint_from_svg(sample_fp_svg)
        self.assertIsNotNone(fp)
        self.assertEqual(len(fp["pads"]), 3)
        self.assertEqual(len(fp["tracks"]), 1)

        uri = cad_preview.render_detailed_footprint_svg(fp)
        self.assertIsNotNone(uri)
        self.assertTrue(uri.startswith("data:image/svg+xml;base64,"))
        svg = base64.b64decode(uri.split(",", 1)[1]).decode("utf-8")
        self.assertIn("#050607", svg)   # dark Altium background
        self.assertIn("#00b42a", svg)   # green courtyard
        self.assertIn("#7c148f", svg)   # purple soldermask expansion
        self.assertIn("#ff2020", svg)   # top red copper pads
        self.assertIn("#f5e814", svg)   # yellow silkscreen
        self.assertIn("url(#bodyHatch)", svg)  # magenta 3D body hatch
        self.assertIn('fill="#ff00ff"', svg)   # magenta pin 1 dot
        self.assertIn(">1</text>", svg)        # pad pin numbers
        self.assertIn(">2</text>", svg)
        self.assertIn(">3</text>", svg)

        # Multi-subpath SVG path must split on M without stray connecting lines
        subpaths = cad_preview._svg_path_polylines("M 4000 3000 L 4010 3000 M 4000 3010 H 4010", 4000, 3000)
        self.assertEqual(len(subpaths), 2)
        self.assertEqual(len(subpaths[0]), 2)
        self.assertEqual(len(subpaths[1]), 2)

        sample_sym_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="338.9 249.5 132.1 90.5">'
            '<g c_partid="part_pin" c_spicepin="8" c_origin="350,270" c_rotation="180">'
            '<path d="M350,270 h20"/><text>VIN</text><text>8</text></g>'
            '<g c_partid="part_pin" c_spicepin="1" c_origin="460,270" c_rotation="0">'
            '<path d="M460,270 h-20"/><text>VOUT</text><text>1</text></g>'
            '</svg>'
        )
        sym_meta = cad_preview.extract_symbol_pins(sample_sym_svg)
        self.assertIsNotNone(sym_meta)
        self.assertEqual(len(sym_meta["pins"]), 2)
        self.assertEqual(sym_meta["pins"][0]["num"], "8")
        self.assertEqual(sym_meta["pins"][0]["name"], "VIN")
        self.assertEqual((sym_meta["pins"][0]["x2"], sym_meta["pins"][0]["y2"]), (370.0, 270.0))

        rot, trans = cad_preview._parse_pro_transform("599.999,100,0,90,0,0,0,-43.307,-118.11")
        self.assertEqual(rot, [0.0, 0.0, 90.0])
        self.assertAlmostEqual(trans[1], -1.1, places=2)
        self.assertAlmostEqual(trans[2], -3.0, places=2)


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

    def test_passive_category_and_standard_symbol_svg(self):
        ferrite = {"family": "Filters", "subcategory": "Ferrite Beads", "description": "600Ω@100MHz 0603", "specs": {"Impedance @ Frequency": "600Ω@100MHz"}}
        self.assertEqual(altium.passive_category(ferrite), "FerriteBeads")
        self.assertEqual(altium.passive_display_value(ferrite, "FerriteBeads"), "600Ω@100MHz")
        fb_svg = cad_preview.standard_passive_symbol_svg(ferrite, "FerriteBeads", value="600Ω@100MHz")
        self.assertTrue(fb_svg.startswith("data:image/svg+xml;base64,"))
        self.assertIn("FB?", base64.b64decode(fb_svg.split(",", 1)[1]).decode("utf-8"))

        res = {"family": "Direnç", "subcategory": "Chip Resistor - Surface Mount", "description": "10kΩ 0603"}
        iec_svg = cad_preview.standard_passive_symbol_svg(res, "Resistors", resistor_style="iec", passive_span="300", value="10kΩ")
        ieee_svg = cad_preview.standard_passive_symbol_svg(res, "Resistors", resistor_style="ieee", passive_span="400", value="10kΩ")
        self.assertIn("<rect ", base64.b64decode(iec_svg.split(",", 1)[1]).decode("utf-8"))
        self.assertIn("<polyline ", base64.b64decode(ieee_svg.split(",", 1)[1]).decode("utf-8"))

        res_array = {"family": "Direnç", "subcategory": "Resistor Networks, Arrays", "description": "10kΩ 4-resistor array"}
        self.assertIsNone(cad_preview.standard_passive_symbol_svg(res_array, "Resistors", value="10kΩ"))

        self.assertEqual(altium.clean_designator("IC"), "IC?")
        self.assertEqual(altium.clean_designator("U?"), "U?")
        self.assertEqual(altium.clean_designator(""), "")
        with self.assertRaises(ValueError):
            altium.clean_designator("123?")


class JunctionRetargetTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "Windows-only NTFS junction test")
    def test_python_retarget_junction_swaps_target_atomically(self):
        helper = ROOT / "integration" / "Library" / "StandardPassives" / "retarget-junction.py"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dir_a = root / "rev-a"
            dir_b = root / "rev-b"
            link = root / "Current"
            dir_a.mkdir()
            dir_b.mkdir()
            (dir_a / "marker.txt").write_text("A", encoding="utf-8")
            (dir_b / "marker.txt").write_text("B", encoding="utf-8")
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(dir_a)], check=True, stdout=subprocess.DEVNULL)
            self.assertEqual((link / "marker.txt").read_text(encoding="utf-8"), "A")
            subprocess.run([sys.executable, str(helper), str(link), str(dir_b)], check=True)
            self.assertEqual((link / "marker.txt").read_text(encoding="utf-8"), "B")
            self.assertEqual(link.resolve(), dir_b.resolve())
            link.rmdir()


class JlcpcbRulesTests(unittest.TestCase):
    def test_rul_format_matches_altium_pilcrow_cp1252_structure(self):
        raw = jlcpcb_rules.generate_rul_bytes({"layers": 4, "outerCopper": "1", "innerCopper": "0.5", "precision": "standard"})
        self.assertTrue(raw.endswith(b"\xb6\r\n"))
        lines = [line for line in raw.split(b"\r\n") if line]
        self.assertGreaterEqual(len(lines), 35)
        kinds = set()
        for line in lines:
            self.assertTrue(line.endswith(b"\xb6"))
            decoded = line[:-1].decode("cp1252")
            kv = dict(part.split("=", 1) for part in decoded.split("|") if "=" in part)
            self.assertIn("RULEKIND", kv)
            self.assertIn("NAME", kv)
            self.assertEqual(len(kv["UNIQUEID"]), 8)
            self.assertTrue(kv["UNIQUEID"].isupper() and kv["UNIQUEID"].isalpha())
            kinds.add(kv["RULEKIND"])
        for required in (
            "Clearance", "Width", "RoutingTopology", "RoutingPriority", "RoutingLayers",
            "RoutingCorners", "RoutingVias", "FanoutControl", "DiffPairsRouting",
            "PlaneConnect", "PlaneClearance", "PolygonConnect",
            "SolderMaskExpansion", "PasteMaskExpansion", "MinimumSolderMaskSliver",
            "FabricationTestpoint", "FabricationTestPointUsage",
            "AssemblyTestpoint", "AssemblyTestPointUsage",
            "MinimumAnnularRing", "HoleSize", "LayerPairs", "HoleToHoleClearance",
            "SilkToSolderMaskClearance", "SilkToSilkClearance",
            "BoardOutlineClearance", "ShortCircuit", "UnRoutedNet", "NetAntennae",
            "UnpouredPolygon", "ComponentClearance", "Height",
        ):
            self.assertIn(required, kinds)

    def test_layer_split_custom_overrides_and_dfm_warnings(self):
        text = jlcpcb_rules.generate_rul_text({
            "layers": 4, "outerCopper": "2", "innerCopper": "0.5",
            "precision": "standard", "maskColor": "black_white", "edgeType": "vcut", "maskExpansion": 0,
        })
        self.assertIn("NAME=JLCPCB_Clearance_Outer|", text)
        self.assertIn("NAME=JLCPCB_Clearance_Inner|", text)
        self.assertIn("TOPLAYER_MINWIDTH=5.9055mil", text)
        self.assertIn("MIDLAYER1_MINWIDTH=3.5433mil", text)
        self.assertIn("NAME=JLCPCB_BoardOutline|", text)
        self.assertIn("GAP=15.748mil", text)
        self.assertIn("EXPANSION=0mil", text)
        self.assertIn("MINSOLDERMASKWIDTH=7.874mil", text)

        bw = jlcpcb_rules.generate_rul_text({"layers": 2, "outerCopper": "1", "maskColor": "black_white"})
        self.assertIn("MINSOLDERMASKWIDTH=5.1181mil", bw)

        # Custom overrides & DFM warning detection
        custom_preview = jlcpcb_rules.preview_rules(
            {"layers": 2, "outerCopper": "1", "precision": "recommended"},
            {"outerMinWidthMm": 0.08, "powerMinWidthMm": 0.6, "cornerStyle": "Rounded", "includeFanoutRules": False},
        )
        self.assertTrue(custom_preview["hasCustom"])
        self.assertTrue(custom_preview["filename"].endswith("_Custom.RUL"))
        self.assertTrue(any(w["key"] == "outerMinWidthMm" for w in custom_preview["warnings"]))
        custom_rul = jlcpcb_rules.generate_rul_text(
            {"layers": 2, "outerCopper": "1", "precision": "recommended"},
            {"outerMinWidthMm": 0.08, "powerMinWidthMm": 0.6, "cornerStyle": "Rounded", "includeFanoutRules": False},
        )
        self.assertIn("CORNERSTYLE=Rounded", custom_rul)
        self.assertNotIn("RULEKIND=FanoutControl", custom_rul)

    def test_backend_rules_preview_export_and_preset_pack(self):
        preview = panel_backend.handle("rules", {"mode": "preview", "options": {"layers": 2, "outerCopper": "1"}}, lambda *_: None)
        self.assertEqual(preview["filename"], "JLCPCB_2L_1oz_Recommended.RUL")
        self.assertGreaterEqual(preview["ruleCount"], 35)
        self.assertIn("values", preview)
        self.assertIn("limits", preview)

        with tempfile.TemporaryDirectory() as tmp:
            single = panel_backend.handle(
                "settings",
                {
                    "rulesAction": "export",
                    "path": tmp,
                    "options": {"layers": 4, "outerCopper": "1", "precision": "standard"},
                    "overrides": {"boardOutlineMm": 0.30},
                },
                lambda *_: None,
            )
            self.assertTrue(Path(single["path"]).is_file())
            self.assertEqual(single["filename"], "JLCPCB_4L_1oz_StandardMin_Custom.RUL")
            self.assertIn("GAP=11.811mil", Path(single["path"]).read_bytes().decode("cp1252"))

            pack_dir = Path(tmp) / "pack"
            pack = panel_backend.handle("rules", {"mode": "exportPack", "path": str(pack_dir)}, lambda *_: None)
            self.assertEqual(pack["count"], len(jlcpcb_rules.STANDARD_PRESETS))
            self.assertEqual(len(list(pack_dir.glob("*.RUL"))), len(jlcpcb_rules.STANDARD_PRESETS))


class JlcpcbStackupTests(unittest.TestCase):
    def test_stackup_names_copper_layers_L1_to_LN_and_merges_prepregs(self):
        # Verify consecutive prepreg merging produces exact summed thickness and weighted Dk
        merged = jlcpcb_stackup._merge_consecutive_dielectrics([
            {"kind": "copper", "thicknessMm": 0.035},
            {"kind": "prepreg", "material": "1080*1", "thicknessMm": 0.0764, "dk": 3.91},
            {"kind": "prepreg", "material": "1080*1", "thicknessMm": 0.0764, "dk": 3.91},
            {"kind": "copper", "thicknessMm": 0.0152},
        ])
        self.assertEqual(len(merged), 3)
        self.assertEqual(merged[1]["material"], "2x 1080")
        self.assertAlmostEqual(merged[1]["thicknessMm"], 0.1528, places=4)
        self.assertAlmostEqual(merged[1]["dk"], 3.91, places=2)

        # Offline deterministic test (mock fetch_templates -> fallback)
        orig_fetch = jlcpcb_stackup.fetch_templates
        try:
            jlcpcb_stackup.fetch_templates = lambda opts=None: jlcpcb_stackup._FALLBACK_TEMPLATES[(4, 1.6, "1", "0.5")]
            text = jlcpcb_stackup.generate_stackup_text(
                {"layers": 4, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5", "templateCode": "JLC04161H-7628"},
                layer_roles={"L2": "INTERNAL_PLANE", "L3": "SIGNAL"},
            )
            self.assertTrue(text.startswith("|STACKUPVERSION=1|"))
            self.assertIn("DISPLAYUNIT=0", text)
            for name in ("L1", "L2", "L3", "L4"):
                self.assertIn(f"NAME={name}|", text)
            self.assertIn("TYPE=INTERNAL_PLANE|", text)
            self.assertIn("TYPE=SIGNAL|", text)
            self.assertIn("DIELMATERIAL=7628*1", text)
            self.assertIn("DIELHEIGHT=0.2104mm", text)
            self.assertIn("DIELHEIGHT=1.065mm", text)
            self.assertIn("NAME=Mechanical 1|", text)
            self.assertIn("NAME=Mechanical 32|", text)

            with tempfile.TemporaryDirectory() as tmp:
                res = panel_backend.handle(
                    "settings",
                    {
                        "stackupAction": "export",
                        "path": tmp,
                        "options": {"layers": 4, "boardThickness": 1.6, "outerCopper": "1", "innerCopper": "0.5", "templateCode": "JLC04161H-7628"},
                        "layerRoles": {"L2": "SIGNAL", "L3": "INTERNAL_PLANE"},
                    },
                    lambda *_: None,
                )
                self.assertTrue(Path(res["path"]).is_file())
                self.assertTrue(res["filename"].endswith(".stackup"))
                self.assertEqual(res["layerCount"], 4)
        finally:
            jlcpcb_stackup.fetch_templates = orig_fetch


if __name__ == "__main__":
    unittest.main()
