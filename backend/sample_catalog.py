from contextlib import closing
from pathlib import Path
import json
import sqlite3
import sys
import tempfile

from catalog import refresh

# The small bundled fixture uses part identifiers and example stock counts.
PARTS = (
    (2040, "Embedded Processors & Controllers", "Microcontrollers (MCU/MPU/SOC)",
     "RP2040", "LQFN-56(7x7)", "Raspberry Pi", "extended", '[{"qFrom":1,"price":0.82}]', "Dual-core microcontroller",
     {"CPU Core": "ARM Cortex-M0+", "CPU Maximum Speed": "133MHz", "RAM Size": "264KB"}),
    (25804, "Resistors", "Chip Resistor - Surface Mount",
     "0603WAF1002T5E", "0603", "UNI-ROYAL", "base", '[{"qFrom":1,"price":0.0014}]', "10 kΩ chip resistor",
     {"Resistance": "10kΩ", "Tolerance": "±1%", "Power(Watts)": "100mW"}),
    (655266, "Interface", "Analog Switches, Multiplexers",
     "ADG211AKRZ-REEL7", "SOIC-16", "Analog Devices", "extended", '[{"qFrom":1,"price":1.45}]', "Four-channel analog switch",
     {"Number of Channels": "4"}),
)


def build_sample(target):
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        seed = Path(folder) / "seed.sqlite"
        with closing(sqlite3.connect(seed)) as db, db:
            db.executescript("""
                CREATE TABLE jlc_components(lcsc, category, subcategory, mfr, package, manufacturer,
                    present, stock, library_type, preferred, price, description, attributes, fetched_at, datasheet);
                CREATE TABLE lcsc_components(lcsc, image);
            """)
            db.executemany("INSERT INTO jlc_components VALUES (?,?,?,?,?,?,1,1,?,0,?,?,?,0,'')",
                           ((*part[:-1], json.dumps(part[-1], ensure_ascii=False)) for part in PARTS))
        count = refresh(target, source=seed)
    with closing(sqlite3.connect(target)) as db, db:
        db.execute("UPDATE metadata SET source='sample'")
    return count


if __name__ == "__main__":
    target = Path(sys.argv[1]).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    print(f"Built sample catalog with {build_sample(target)} parts.")
