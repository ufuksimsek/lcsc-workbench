"""Shared catalog constants, live stock/media helpers, and category taxonomy loader."""

import json
import re
from pathlib import Path
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen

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
# Keep legacy family keys so saved UI category states and passive routing continue to work.
FAMILY_LABELS = {**{key: name for name, key in FAMILIES.items()}}
FAMILY_ALIASES = {
    **FAMILIES,
    "Inductors/Coils/Transformers": "Bobin",
    "Inductors & Chokes & Transformers": "Bobin",
    "Power Supply Chip": "Power Management (PMIC)",
    "Power Management ICs": "Power Management (PMIC)",
    "Power Management": "Power Management (PMIC)",
    "Triode/MOS Tube/Transistor": "Transistors/Thyristors",
    "Transistors": "Transistors/Thyristors",
    "Communication Interface Chip/UART/485/232": "Interface",
    "Interface ICs": "Interface",
    "ADC/DAC/Data Conversion": "Data Acquisition",
    "Analog ICs": "Data Acquisition",
    "Data Converters": "Data Acquisition",
    "Operational Amplifier/Comparator": "Amplifiers/Comparators",
    "Amplifiers": "Amplifiers/Comparators",
    "Single Chip Microcomputer/Microcontroller": "Embedded Processors & Controllers",
    "Logic ICs": "Logic",
    "TVS/Fuse/Board Level Protection": "Circuit Protection",
    "Fuses": "Circuit Protection",
    "Crystal Oscillator/Oscillator/Resonator": "Crystals, Oscillators, Resonators",
    "Crystals": "Crystals, Oscillators, Resonators",
    "Resonators/Oscillators": "Crystals, Oscillators, Resonators",
    "Bead/Filter/EMI Optimization": "Filters",
    "Filters/EMI Optimization": "Filters",
    "RTC/Clock Chip": "Clock/Timing",
    "Clock And Timing": "Clock/Timing",
    "Nixie Tube Driver/LED Driver": "LED Drivers",
    "Display Modules / LED Drivers / Display Drivers": "LED Drivers",
    "Key/Switch": "Switches",
    "Radio Frequency Chip/Antenna": "RF And Wireless",
    "RF & Radio": "RF And Wireless",
    "Optocouplers/Photocouplers": "Optoisolators",
    "Optocoupler": "Optoisolators",
    "Photoelectric Devices": "Optoelectronics",
    "LED/Photoelectric Devices": "Optoelectronics",
    "Audio Components/Vibration Motors": "Audio Products / Vibration Motors",
    "Audio Products/Micromotors": "Audio Products / Vibration Motors",
    "Hardware Fasteners": "Hardware/Fasteners/Sealing",
    "Wires And Cables": "Wire/Cable/DataCable",
    "Wires and cables": "Wire/Cable/DataCable",
    "Terminal": "Connectors",
    "Consumables And Auxiliary Materials": "Consumables",
    "Other": "Others",
}
SUBCATEGORY_OVERRIDES = {
    "Optocouplers - Phototransistor Output": ("Optoisolators", "Transistor, Photovoltaic Output Optoisolators"),
    "Transistor Output Optocoupler": ("Optoisolators", "Transistor, Photovoltaic Output Optoisolators"),
    "Optocouplers - Logic Output": ("Optoisolators", "Logic Output Optoisolators"),
    "Logic Output Optocoupler": ("Optoisolators", "Logic Output Optoisolators"),
    "Solid State Relays - MOS Output (PhotoMOS)": ("Optoisolators", "Solid State Relays (MOS Output)"),
    "Optocouplers - Thyristor Signal Output": ("Optoisolators", "Triac, SCR Output Optoisolators"),
    "Photoelectric Thyristor (Solid State Relays)": ("Optoisolators", "Solid State Relays (Triac Output)"),
    "Optocouplers": ("Optoisolators", "Optocouplers"),
    "Infrared (IR) LEDs": ("Optoelectronics", "Infrared LED Emitters"),
    "IGBT": ("Transistors/Thyristors", "IGBTs"),
    "Motor Drivers": ("Motor Driver ICs", "Motor Drivers"),
    "Darlington Transistor Array Driver": ("Transistors/Thyristors", "Darlington Transistor Array Driver"),
    "Cables and wire clips": ("Wire/Cable/DataCable", "Cables And Wire Clips"),
}
PREFIXES = {"p": 1e-12, "n": 1e-9, "u": 1e-6, "m": 1e-3, "": 1, "k": 1e3, "M": 1e6, "G": 1e9}
PAGE_SIZE = 80
FACET_SIZE = 60
FIELDS = ("package", "part_class", "maker")
CATEGORIES_FILE = Path(__file__).resolve().parent / "categories.json"


def load_categories(path=CATEGORIES_FILE):
    if not Path(path).is_file():
        return []
    tree = json.loads(Path(path).read_text(encoding="utf-8"))
    groups = []
    for family, subcategories in tree.items():
        for subcategory in subcategories:
            groups.append([family, subcategory, None])
    return groups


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
