# Workbench passive footprints

These two-terminal Altium PcbLib files were generated from the Workbench dimensions in the source file generate.py. Workbench includes one nominal reflow profile for each of eight SMD sizes in each family. Paste and solder mask expansion follow PCB rules. The pads are on top copper with pad 1 on the left. Mechanical 1 shows the nominal body outline. Parts from 0402 upward include top silkscreen strokes.

| Inch code | Metric code | Chip resistor | Multilayer ceramic capacitor |
|---|---|---|---|
| 01005 | 0402 | RES 01005_0402 | CAP 01005_0402 |
| 0201 | 0603 | RES 0201_0603 | CAP 0201_0603 |
| 0402 | 1005 | RES 0402_1005 | CAP 0402_1005 |
| 0603 | 1608 | RES 0603_1608 | CAP 0603_1608 |
| 0805 | 2012 | RES 0805_2012 | CAP 0805_2012 |
| 1206 | 3216 | RES 1206_3216 | CAP 1206_3216 |
| 1210 | 3225 | RES 1210_3225 | CAP 1210_3225 |
| 2512 | 6432 | RES 2512_6432 | CAP 2512_6432 |

Check the land pattern against the selected manufacturer's drawing and the assembler's rules, especially for miniature parts or variants with different terminations. Each footprint contains a nominal STEP body. Its dimensions describe the package family, so verify part-specific height and termination geometry separately.

To regenerate in a development environment, run footprints/generate_step.py with FreeCAD's Python and an output folder for the STEP files. Then use the Python environment with altium-monkey 2026.11.26 to run python footprints/generate.py footprints <step-folder>. The beta build copies the generated PcbLib files.
