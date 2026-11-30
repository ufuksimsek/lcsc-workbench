"""Generate the Workbench-owned, two-terminal SMD passive land patterns."""

import argparse
from pathlib import Path


# All dimensions are millimeters. Each family lists (pad length, pad width, pad pitch).
# These are nominal Workbench profiles for reflow assembly.
PROFILES = {
    "01005": ("0402", (0.40, 0.20), (0.20, 0.23, 0.30), (0.20, 0.24, 0.30)),
    "0201": ("0603", (0.60, 0.30), (0.28, 0.33, 0.48), (0.31, 0.36, 0.47)),
    "0402": ("1005", (1.00, 0.50), (0.53, 0.58, 0.95), (0.46, 0.60, 0.95)),
    "0603": ("1608", (1.60, 0.80), (0.75, 0.90, 1.48), (0.70, 0.90, 1.43)),
    "0805": ("2012", (2.00, 1.25), (0.87, 1.30, 1.90), (0.76, 1.28, 1.90)),
    "1206": ("3216", (3.20, 1.60), (0.95, 1.65, 2.91), (0.90, 1.70, 2.98)),
    "1210": ("3225", (3.20, 2.50), (1.02, 2.55, 2.92), (1.02, 2.55, 2.94)),
    "2512": ("6432", (6.35, 3.20), (1.46, 3.27, 5.64), (1.35, 3.30, 5.59)),
}


# Nominal body heights for the illustrative STEP models (resistor, MLCC), in mm.
HEIGHTS = {
    "01005": (0.13, 0.20), "0201": (0.23, 0.30), "0402": (0.35, 0.50),
    "0603": (0.45, 0.80), "0805": (0.55, 0.90), "1206": (0.55, 1.25),
    "1210": (0.60, 1.60), "2512": (0.65, 2.00),
}


def mils(*values):
    return tuple(value / 0.0254 for value in values)


def create_library(output, step_dir, size, metric, body, pads, *, resistor):
    from altium_monkey import AltiumPcbLib, PcbLayer
    folder, label, prefix = (
        ("Resistor - Chip", "RESISTOR - CHIP", "RES") if resistor
        else ("Capacitor - MLCC", "CAPACITOR - MLCC", "CAP")
    )
    model = f"{prefix} {size}_{metric}"
    pad_length, pad_width, pitch = pads
    library = AltiumPcbLib()
    height, = mils(HEIGHTS[size][0 if resistor else 1])
    footprint = library.add_footprint(model, height=f"{height:.6f}mil",
                                      description=f"Workbench nominal SMD {size} {label}")
    for pin, offset in (("1", -pitch / 2), ("2", pitch / 2)):
        footprint.add_pad(
            designator=pin, position_mils=mils(offset, 0), width_mils=mils(pad_length)[0],
            height_mils=mils(pad_width)[0], layer=PcbLayer.TOP, shape="rounded_rectangle",
            corner_radius_percent=20, hole_size_mils=0, plated=False,
            solder_mask_expansion_mode="rule", paste_mask_expansion_mode="rule",
        )

    half_length, half_width = (dimension / 2 for dimension in body)
    outline = [(-half_length, -half_width), (half_length, -half_width),
               (half_length, half_width), (-half_length, half_width)]
    for start, end in zip(outline, outline[1:] + outline[:1]):
        footprint.add_track(mils(*start), mils(*end), width_mils=mils(0.05)[0],
                            layer=PcbLayer.MECHANICAL_1)
    if size not in ("01005", "0201"):
        ink_x = min(half_length, (pitch - pad_length) / 2)
        ink_y = max(half_width, pad_width / 2) + 0.22
        for y in (-ink_y, ink_y):
            footprint.add_track(mils(-ink_x, y), mils(ink_x, y),
                                width_mils=mils(0.12)[0], layer=PcbLayer.TOP_OVERLAY)
    step_path = step_dir / f"{model}.step"
    embedded = library.add_embedded_model(model_data=step_path.read_bytes(), name=step_path.name)
    footprint.add_embedded_3d_model(
        embedded, overall_height_mils=height, bounds_mils=mils(-half_length, -half_width, half_length, half_width),
        standoff_height_mils=0, name="Workbench nominal body",
    )
    path = output / folder / f"PCB - {label} - {model}.PcbLib"
    path.parent.mkdir(parents=True, exist_ok=True)
    library.save(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("step_dir", type=Path)
    args = parser.parse_args()
    for size, (metric, body, resistor, capacitor) in PROFILES.items():
        create_library(args.output, args.step_dir, size, metric, body, resistor, resistor=True)
        create_library(args.output, args.step_dir, size, metric, body, capacitor, resistor=False)


if __name__ == "__main__":
    main()
