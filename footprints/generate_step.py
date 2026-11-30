"""Generate nominal chip body STEP models using FreeCAD's Python runtime."""

import argparse
from pathlib import Path

import FreeCAD
import Part

from generate import HEIGHTS, PROFILES


def chip(length, width, height):
    terminal = length * 0.2
    make_box = Part.makeBox
    vector = FreeCAD.Vector
    left = make_box(terminal, width, height, vector(-length / 2, -width / 2, 0))
    right = make_box(terminal, width, height, vector(length / 2 - terminal, -width / 2, 0))
    body = make_box(length - terminal * 2, width * 0.94, height * 0.92,
                    vector(-length / 2 + terminal, -width * 0.47, height * 0.04))
    return Part.makeCompound([body, left, right])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    output = parser.parse_args().output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    for size, (metric, body, _, _) in PROFILES.items():
        for family, height in zip(("RES", "CAP"), HEIGHTS[size], strict=True):
            chip(*body, height).exportStep(str(output / f"{family} {size}_{metric}.step"))


if __name__ == "__main__":
    main()
