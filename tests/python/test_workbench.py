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


if __name__ == "__main__":
    unittest.main()
