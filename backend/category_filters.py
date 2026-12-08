"""Recommended catalog facets for common part categories."""

from catalog import FAMILY_LABELS, facet_keys


# Alternatives are the field names used by different catalog subcategories.
RESISTORS = (
    ("Resistance", "Resistance", "Resistance @ 25℃", "Total Resistance"),
    ("Tolerance", "Tolerance", "Resistance Tolerance"),
    ("Temperature Coefficient", "Temperature Coefficient"),
    ("Power Rating", "Power(Watts)", "Rated Wattage", "Power Dissipation"),
    ("Voltage Rating", "Voltage Rating", "Voltage - Max"),
)
CAPACITORS = (
    ("Capacitance", "Capacitance"), ("Voltage Rating", "Voltage Rating", "Voltage(AC)"),
    ("Tolerance", "Tolerance"), ("Dielectric", "Dielectric Material", "Temperature Coefficient"),
    ("ESR", "Equivalent Series Resistance(ESR)", "Equivalent Series Resistance"),
    ("Ripple Current", "Ripple Current"),
)
INDUCTORS = (
    ("Inductance", "Inductance", "Inductance @ Frequency"), ("Tolerance", "Tolerance"),
    ("Rated Current", "Current Rating", "Rated input Current"),
    ("Saturation Current", "Current - Saturation(Isat)", "Current - Saturation (Isat)"),
    ("DC Resistance", "DC Resistance(DCR)"), ("Self-Resonant Frequency", "Frequency - Self Resonant"),
)
DIODES = (
    ("Reverse Voltage", "Voltage - DC Reverse(Vr)", "DC Reverse Voltage(Vr)"),
    ("Forward Current", "Current - Rectified", "Continuous Current (Imax)"),
    ("Forward Voltage", "Voltage - Forward(Vf@If)", "Voltage - Forward(Vf)"),
    ("Reverse Leakage", "Reverse Leakage Current (Ir)", "Current - Leakage"),
    ("Recovery Time", "Reverse Recovery Time (trr)"),
)
TRANSISTORS = (
    ("FET Type", "FET Type"), ("Drain–Source Voltage", "Drain to Source Voltage"),
    ("Drain Current", "Current - Continuous Drain(Id)", "Maximum Continuous Current"),
    ("RDS(on)", "RDS(on)"), ("Gate Threshold Voltage", "Gate Threshold Voltage (Vgs(th))"),
    ("Gate Charge", "Gate Charge(Qg)"),
)
TRANSISTOR_BJT = (
    ("Configuration", "Configuration"), ("Collector–Emitter Voltage", "Collector - Emitter Voltage VCEO"),
    ("Collector Current", "Current - Collector(Ic)"), ("DC Current Gain", "DC Current Gain"),
    ("Transition Frequency", "Transition frequency(fT)"),
)
POWER = (
    ("Input Voltage", "Input Voltage", "Voltage - Input(DC)", "Vin", "input voltage", "Voltage - Supply"),
    ("Output Voltage", "Output Voltage", "Vout", "output voltage"),
    ("Output Current", "Output Current", "Output Current(Max)", "Iout", "Output current"),
    ("Topology", "Topology"), ("Switching Frequency", "Frequency - Switching", "Switching Frequency"),
    ("Quiescent Current", "Quiescent Current", "Quiescent Current(Iq)", "Supply Current (Iq)"),
)
CRYSTALS = (
    ("Frequency", "Frequency", "Clock Frequency"), ("Load Capacitance", "Load Capacitance"),
    ("Frequency Tolerance", "Frequency Tolerance", "Normal temperature Frequency Tolerance"),
    ("Frequency Stability", "Frequency Stability", "Frequency Stability(Full temperature range)"),
    ("Supply Voltage", "Voltage - Supply"), ("Output Type", "Output Type", "Output"),
)
PROTECTION = (
    ("Stand-Off Voltage", "Reverse Stand-Off Voltage (Vrwm)"), ("Clamping Voltage", "Clamping Voltage"),
    ("Peak Pulse Current", "Peak Pulse Current (Ipp)", "Peak Pulse Current-Ipp (10/1000us)"),
    ("Current Rating", "Current Rating", "Current - Max"), ("Trip Current", "Trip Current"),
    ("Hold Current", "Hold Current"), ("Voltage Rating", "Voltage Rating", "Voltage Rating (DC)", "Voltage - Max"),
)
FUSES = (
    ("Current Rating", "Current Rating", "Current - Max"), ("Voltage Rating", "Voltage Rating (DC)", "Voltage - Max", "Voltage Rating"),
    ("Interrupt Rating", "Interrupt Rating"), ("Hold Current", "Hold Current"), ("Trip Current", "Trip Current"),
    ("Fuse Type", "Fuse Type", "Type"),
)
CONNECTORS = (
    ("Pitch", "Pitch", "Pin Spacing"), ("Positions", "Number of Positions", "Number of Pins", "Number of PINs",
                                       "Number of Positions or Pins", "Number of Contacts"),
    ("Rows", "Number of Rows"), ("Mounting Type", "Mounting Type", "Mounting Style"),
    ("Connector Type", "Connector Type", "Contact Type"), ("Contact Current", "Current Rating", "Contact Current"),
)
AMPLIFIERS = (
    ("Channels", "Number of Channels", "Number of Elements"),
    ("Supply Voltage", "Voltage - Supply", "Maximum Power Supply Range (Vdd-Vss)"),
    ("Gain Bandwidth", "Gain Bandwidth Product", "-3dB Bandwidth", "Bandwidth"),
    ("Input Offset Voltage", "Vos - Input Offset Voltage"), ("Slew Rate", "Slew Rate"), ("Rail-to-Rail", "Rail to Rail", "Rail To Rail"),
)
LOGIC = (
    ("Logic Type", "Logic Type", "Function"), ("Logic Family", "Logic Family", "Series"),
    ("Supply Voltage", "Voltage - Supply", "Voltage - Supply(VCCA)"),
    ("Propagation Delay", "Propagation Delay"), ("Channels", "Number of Channels", "Number of Circuits", "Number of Gates"),
)
INTERFACE = (
    ("Interface", "Interface", "Interface Type", "Protocol"),
    ("Data Rate", "Data Rate", "Data Rate(Max)"), ("Supply Voltage", "Voltage - Supply", "Voltage - Supply (IC)"),
    ("Channels", "Number of Channels", "Number of channels", "number of channels"),
)
CONVERTERS = (
    ("Resolution", "Resolution (Bits)", "Resolution"), ("Sampling Rate", "Sampling Rate"),
    ("Channels", "Number of Channels", "number of channels"), ("Interface", "Interface"),
    ("Supply Voltage", "Voltage - Supply"), ("Voltage Reference", "Voltage Reference"),
)

PROFILES = {
    "Resistors": RESISTORS, "Capacitors": CAPACITORS, "Inductors, Coils, Chokes": INDUCTORS,
    "Diodes": DIODES, "Transistors/Thyristors": TRANSISTORS + TRANSISTOR_BJT, "Transistors": TRANSISTORS + TRANSISTOR_BJT,
    "Connectors": CONNECTORS, "Power Management (PMIC)": POWER, "Power Management ICs": POWER,
    "Power Modules": (
        *POWER[:3], ("Output Power", "Output Power", "output power"),
        ("Isolation Voltage", "Isolation Voltage(Vrms)", "Voltage - Isolation"), POWER[4],
    ),
    "Crystals, Oscillators, Resonators": CRYSTALS, "Crystals": CRYSTALS, "Resonators/Oscillators": CRYSTALS,
    "Circuit Protection": PROTECTION, "Fuses": FUSES,
    "Amplifiers/Comparators": AMPLIFIERS, "Amplifiers": AMPLIFIERS, "Operational Amplifier/Comparator": AMPLIFIERS,
    "Logic": LOGIC, "Logic ICs": LOGIC,
    "Interface": INTERFACE, "Interface ICs": INTERFACE,
    "Data Acquisition": CONVERTERS, "Analog ICs": CONVERTERS, "ADC/DAC/Data Conversion": CONVERTERS,
    "Switches": (
        ("Switch Type", "Switch Type", "Type"), ("Circuit", "Circuit", "Contact Form"),
        ("Mounting Type", "Mounting Type"), ("Force", "Operating Force"), ("Current Rating", "Current Rating", "Contact Current"),
        ("Voltage Rating", "Voltage Rating", "Voltage Rating (Max)"),
    ),
    "Embedded Processors & Controllers": (
        ("CPU Core", "CPU Core"), ("Clock Speed", "CPU Maximum Speed", "Clock Rate"),
        ("Program Memory", "Program Storage Size"), ("RAM", "RAM Size", "On-chip RAM"),
        ("I/O Pins", "Number of I/O"), ("Supply Voltage", "Voltage - Supply"),
    ),
    "Memory": (
        ("Memory Size", "Memory Size"), ("Interface", "Interface"), ("Supply Voltage", "Voltage - Supply"),
        ("Clock Frequency", "Clock Frequency"), ("Access Time", "Access Time"),
    ),
    "Sensors": (
        ("Interface", "Interface", "Interface Type"), ("Supply Voltage", "Voltage - Supply", "Supply Voltage"),
        ("Measurement Range", "Measurement Range", "Sensing Range", "Measuring Range"),
        ("Accuracy", "Absolute Accuracy", "Accuracy of Operating Temperature"),
        ("Sensitivity", "Sensitivity"), ("Resolution", "Resolution", "Resolution (Bits)"),
    ),
}

SUBCATEGORY_PROFILES = {
    ("Resistors", "NTC Thermistors"): (
        ("Resistance at 25 °C", "Resistance @ 25℃"), ("Resistance Tolerance", "Resistance Tolerance"),
        ("Beta at 25/85 °C", "B Constant (25℃/85℃)"), ("Beta at 25/50 °C", "B Constant (25℃/50℃)"),
        ("Beta Tolerance", "B Constant Tolerance"), ("Power Rating", "Power(Watts)"),
    ),
    ("Diodes", "Zener Diodes"): (("Zener Voltage", "Zener Voltage(Nom)", "Zener Voltage(Range)"), ("Tolerance", "Tolerance"), *DIODES),
    ("Circuit Protection", "Resettable Fuses"): FUSES,
    ("Circuit Protection", "Disposable Fuses"): FUSES,
    ("Power Management (PMIC)", "Voltage Regulators - Linear, Low Drop Out (LDO) Regulators"):
        (*POWER[:3], ("Dropout Voltage", "Voltage Dropout"), POWER[-1], ("PSRR", "Power Supply Rejection Ratio (PSRR)")),
    ("Interface", "Analog Switches, Multiplexers"): (
        ("On Resistance", "Ron", "RDS(on)"), ("Switch Circuit", "Switch Circuit"),
        ("Bandwidth", "-3dB Bandwidth", "Bandwidth"), INTERFACE[-1], INTERFACE[2],
        ("Charge Injection", "Charge Injection"),
    ),
}
for family in ("Transistors", "Transistors/Thyristors"):
    SUBCATEGORY_PROFILES[(family, "MOSFETs")] = TRANSISTORS
    SUBCATEGORY_PROFILES[(family, "Bipolar (BJT)")] = TRANSISTOR_BJT


def recommended_filters(database, family, subgroup):
    name = FAMILY_LABELS.get(family, family)
    profile = SUBCATEGORY_PROFILES.get((name, subgroup), PROFILES.get(name))
    if profile is None:
        return []
    available = set(facet_keys(database, family, subgroup))
    filters = []
    for label, *alternatives in profile:
        key = next((candidate for candidate in alternatives if candidate in available), None)
        if key is not None:
            filters.append((key, label))
    return [*filters[:6], ("package", "Package")]
