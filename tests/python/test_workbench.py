import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

import altium  # noqa: E402
import cad_preview  # noqa: E402
import catalog  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
