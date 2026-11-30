"""Parse and compare catalog attributes in their base units."""

import math
import re
from functools import lru_cache

PARAMETERS = {
    "Ω": ("Resistance", "Resistance @ 25℃", "Total Resistance", "DC Resistance(DCR)",
          "Equivalent Series Resistance(ESR)", "Equivalent Series Resistance", "RDS(on)", "Ron"),
    "F": ("Capacitance", "Load Capacitance", "Con"),
    "H": ("Inductance", "Inductance @ Frequency"),
    "%": ("Tolerance", "Resistance Tolerance", "B Constant Tolerance"),
    "ppm": ("Frequency Tolerance", "Normal temperature Frequency Tolerance",
            "Frequency Stability", "Frequency Stability(Full temperature range)"),
    "ppm/°C": ("Temperature Coefficient",),
    "W": ("Power(Watts)", "Rated Wattage", "Power Dissipation", "Output Power", "output power"),
    "V": ("Voltage Rating", "Voltage Rating (DC)", "Voltage Rating (Max)", "Voltage - Max", "Voltage(AC)",
          "Voltage - DC Reverse(Vr)", "DC Reverse Voltage(Vr)", "Voltage - Forward(Vf@If)", "Voltage - Forward(Vf)",
          "Zener Voltage(Nom)", "Zener Voltage(Range)", "Drain to Source Voltage", "Collector - Emitter Voltage VCEO",
          "Gate Threshold Voltage (Vgs(th))", "Input Voltage", "Voltage - Input(DC)", "Vin", "input voltage",
          "Voltage - Supply", "Voltage - Supply (IC)", "Voltage - Supply(VCCA)", "Output Voltage", "Vout",
          "output voltage", "Voltage Dropout", "Reverse Stand-Off Voltage (Vrwm)", "Clamping Voltage",
          "Isolation Voltage(Vrms)", "Voltage - Isolation", "Vos - Input Offset Voltage", "Voltage Reference",
          "Supply Voltage"),
    "A": ("Current Rating", "Rated input Current", "Current - Max", "Current - Saturation(Isat)",
          "Current - Saturation (Isat)", "Current - Rectified", "Continuous Current (Imax)",
          "Reverse Leakage Current (Ir)", "Current - Leakage", "Current - Continuous Drain(Id)",
          "Maximum Continuous Current", "Current - Collector(Ic)", "Output Current", "Output Current(Max)",
          "Iout", "Output current", "Quiescent Current", "Quiescent Current(Iq)", "Supply Current (Iq)",
          "Peak Pulse Current (Ipp)", "Peak Pulse Current-Ipp (10/1000us)", "Trip Current", "Hold Current",
          "Interrupt Rating", "Contact Current", "Ripple Current"),
    "Hz": ("Frequency", "Clock Frequency", "Frequency - Self Resonant", "Frequency - Switching", "Switching Frequency",
           "Transition frequency(fT)", "Gain Bandwidth Product", "-3dB Bandwidth", "Bandwidth",
           "CPU Maximum Speed", "Clock Rate"),
    "s": ("Reverse Recovery Time (trr)", "Propagation Delay", "Access Time", "Turn-on time", "Turn-off time"),
    "mm": ("Pitch", "Pin Spacing", "Body Height", "Length", "Width"),
    "C": ("Gate Charge(Qg)", "Charge Injection"),
    "dB": ("Power Supply Rejection Ratio (PSRR)",),
    "count": ("Number of Positions", "Number of Pins", "Number of PINs", "Number of Positions or Pins",
              "Number of Contacts", "Number of Rows", "Number of Channels", "Number of channels", "number of channels",
              "Number of Elements", "Number of Circuits", "Number of Gates", "Number of I/O", "DC Current Gain",
              "Resolution (Bits)", "Resolution", "Resolution(Bits)", "ADC (Bit)"),
}
UNITS = {key: unit for unit, keys in PARAMETERS.items() for key in keys}
PREFIXES = {"": 1.0, "p": 1e-12, "n": 1e-9, "u": 1e-6, "m": 1e-3, "k": 1e3, "K": 1e3, "M": 1e6, "G": 1e9}
NUMBER = r"[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+-]?\d+)?"
SCALAR = re.compile(rf"({NUMBER})(?:/({NUMBER}))?([^\d]*)")
RESISTOR = re.compile(r"(\d+)([RrKkMm])(\d+)(?:Ω|ohms?)?", re.I)
ALIASES = {
    "Ω": ("ω", "ohm", "ohms", "r"), "V": ("v", "vdc", "vac", "vrms"),
    "%": ("%",), "ppm": ("ppm",), "ppm/°C": ("ppm/°c", "ppm/c", "ppm/k", "ppm"),
    "count": ("bit", "bits",), "mm": ("m",),
}


def _scalar(text, unit):
    if unit == "Ω" and (match := RESISTOR.fullmatch(text)):
        whole, mark, fraction = match.groups()
        prefix = "" if mark.lower() == "r" else mark
        result = float(f"{whole}.{fraction}") * PREFIXES[prefix]
        return float(f"{result:.15g}") if math.isfinite(result) else None
    match = SCALAR.fullmatch(text)
    if match is None:
        return None
    numerator, denominator, suffix = match.groups()
    value = float(numerator.replace(",", "."))
    if denominator:
        divisor = float(denominator.replace(",", "."))
        if not divisor:
            return None
        value /= divisor
    if not suffix:
        return float(f"{value:.15g}") if math.isfinite(value) else None
    accepted = ALIASES.get(unit, (unit.casefold(),))
    if suffix.casefold() in accepted:
        multiplier = 1e3 if unit == "mm" else 1
    elif unit not in ("%", "ppm", "ppm/°C", "count", "dB") and suffix[0] in PREFIXES:
        rest = suffix[1:]
        if rest.casefold() not in accepted and not (unit in ("Ω", "F", "H") and not rest):
            return None
        multiplier = PREFIXES[suffix[0]] * (1e3 if unit == "mm" else 1)
    else:
        return None
    result = value * multiplier
    return float(f"{result:.15g}") if math.isfinite(result) else None


@lru_cache(maxsize=16384)
def interval(unit, value):
    text = re.sub(r"\s+", "", str(value or "") if value != 0 else "0")
    text = text.replace("μ", "u").replace("µ", "u").replace("℃", "°C").replace("−", "-")
    text = text.split("@", 1)[0]
    if unit in ("%", "ppm", "ppm/°C"):
        text = text.removeprefix("±").removeprefix("+/-")
    scalars = [_scalar(piece, unit) for piece in re.split(r"[~～–…]", text, maxsplit=1)]
    if any(value is None for value in scalars):
        return None, None
    if unit in ("%", "ppm", "ppm/°C"):
        worst = max(map(abs, scalars))
        return worst, worst
    return min(scalars), max(scalars)


def parse_ranges(ranges):
    result = {}
    for key, raw in ranges.items():
        if not any(raw):
            continue
        unit = UNITS.get(key)
        if unit is None:
            raise ValueError(f"{key} does not support a numeric range.")
        bounds = []
        for label, text in zip(("minimum", "maximum"), raw):
            lower, upper = interval(unit, text) if text else (None, None)
            if text and (lower is None or lower != upper):
                example = "a number" if unit == "count" else f"a value in {unit} or an equivalent unit"
                raise ValueError(f"Enter {example} for the {key} {label}.")
            bounds.append(lower)
        minimum, maximum = bounds
        if minimum is not None and maximum is not None and minimum > maximum:
            raise ValueError(f"The {key} minimum must be less than or equal to the maximum.")
        result[key] = (unit, minimum, maximum)
    return result
