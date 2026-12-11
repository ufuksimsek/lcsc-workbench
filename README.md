# LCSC Workbench for Altium Designer

LCSC Workbench is a **free, non-commercial, unofficial open-source** dockable panel for Altium Designer that lets you search the live JLCPCB / LCSC catalog, inspect specs and 2D/3D previews, and import & place components directly into a local Altium Integrated Library (`LCSC.IntLib`).

> **Disclaimer:** This is an independent, non-profit community project. It is **not affiliated with, sponsored by, or endorsed by** Altium Limited, JLCPCB, LCSC, or EasyEDA. All product names and trademarks belong to their respective owners. Release archives contain **no** Altium SDK DLLs, license files, or vendor libraries.

Built for Windows with **Altium Designer 26.x (.NET 8 / WebView2)** and **[ref42/npnp](https://github.com/ref42/npnp/releases)**.

## Screenshots

| Live JLCPCB Catalog & Altium-Style 2D Preview | Interactive 2D Footprint Measure Tool (`M`) |
|---|---|
| ![LCSC Workbench main panel with live JLCPCB filters, product photo, pricing, and 2D CAD preview](docs/screenshots/panel-overview.jpg) | ![2D Footprint Measure Tool with magnetic pad snapping and mm/mil readout](docs/screenshots/footprint-measure.jpg) |

### Bidirectional Symbol ↔ 3D PCB Cross-Probing

![Symbol and 3D PCB cross-probing highlighting Pin 13 VDD with translucent PCB](docs/screenshots/symbol-3d-crossprobe.jpg)

### JLCPCB Design Rules (`.RUL`) & Live Layer Stackup (`.stackup`) Studios

| JLCPCB Design Rules Studio (`PCB Rules`) | JLCPCB Live Layer Stackup Studio (`Stackup`) |
|---|---|
| ![JLCPCB Design Rules Studio with 7x7 Clearance Matrix and one-click Apply to Active PCB](docs/screenshots/pcb-rules-studio.png) | ![JLCPCB Live Layer Stackup Studio with L1-L4 copper naming, Plane/Signal toggle, and Apply to Active PCB](docs/screenshots/layer-stackup-studio.png) |

### `LCSC.IntLib` Category Filter, Wildcard Search & Context-Aware PCB Toolbar

![LCSC.IntLib category dropdown, wildcard search, Part Code sorting, and PCB Rules / Stackup toolbar buttons](docs/screenshots/intlib-categories-wildcards.png)

## Features

- **Live JLCPCB catalog search, wildcards & dynamic filters:** Queries JLCPCB's live SMT component catalog directly across all **44 categories and 697 subcategories** — zero 500 MB database downloads required. Supports `*` wildcards on MPNs and LCSC `C` codes (`STM32*`, `*ZGT6`, `STM32*ZGT6`, `C73016*`, `*10k*`), dynamic subcategory quick filters with natural physical unit sorting (`Ω`, `F`, `H`, `V`, `A`), instant facet popups, live **`Apply (N)`** match counts, **In stock only** (default on), **Basic only**, and sorting by **Stock ↓/↑**, **Price ↑/↓**, and **Part Code A→Z / Z→A**.
- **Altium-style 2D CAD preview & Measure Tool (`M`):** High-detail 2D footprint rendering with green courtyard, purple soldermask expansion, color-coded copper pads + drill holes + centered pad pin numbers, yellow silkscreen, magenta 3D body outline, Pin 1 marker, CAD-aligned adaptive grids (`mm` & `mil`), inline scroll-zoom/pan, and a full-size **Measure Tool (`M`)** with magnetic snapping to pad centers, edges, corners, mounting holes, and PCB origin (`D`, `ΔX`, `ΔY`, angle in `mm` / `mil`).
- **Bidirectional Symbol ↔ 2D & 3D Cross-Probing:** Hover or click any pin on the schematic symbol, any row in the searchable **`Pins (N)`** pinout drawer, or any pad on the 2D or 3D PCB to highlight matching pins and pads simultaneously (including thick vivid 3D neon frames visible right through opaque IC packages, plus automatic sub-part switching on multi-part symbols).
- **Instant 3D preview with PCB & transparency controls:** Silent background 3D preloading (OBJ & OCCT WASM STEP) with spinner → green checkmark (`✓`) ready indicator on **`3D(3)`**, smooth animated 2D ↔ 3D camera transitions, 1.6 mm 3D PCB substrate with drilled holes, ENIG gold pads & silkscreen, and 3-level **`Comp.(C)`** and **`PCB(P)`** transparency (`100% / 45% / 0%`).
- **Standardized 2-pin passive symbols & editable designators:** Optional clean Altium-native 2-pin symbols for resistors (`IEC Rectangle` / `IEEE Zigzag`), capacitors, polarized electrolytic capacitors (with automatic geometric polarity detection), inductors, and ferrite beads in `300 mil` or `400 mil` sizes — or keep **Original from LCSC / EasyEDA**. Displays the part's schematic designator (`U?`, `IC?`, `R?`, `C?`, `J?`, etc.) with inline editing before import.
- **JLCPCB Design Rules Studio (`.RUL`) & Direct PCB Apply:** When a `.PcbDoc` is active, open **PCB Rules** from the toolbar to configure JLCPCB-aligned Electrical (7×7 Clearance Matrix), Routing & Vias, Plane & Mask, and Manufacturing rules by layer count, copper weight, soldermask color, and edge milling — export `.RUL` files/packs or click **Apply to Active PCB** (`Ctrl+Z` undo supported). Ready-to-use presets are also included in [`rules/`](rules/).
- **JLCPCB Live Layer Stackup Studio (`.stackup`) & Direct PCB Apply:** On any `.PcbDoc` or Layer Stack Manager tab, open **Stackup** to fetch live JLCPCB impedance stackups (4L–16L) or 2L FR-4 templates with copper layers named **`L1, L2, L3...`**, toggle inner layers between `Signal` and `Plane`, export native `.stackup` files, or apply directly to the active PCB (with an automatic safety confirmation before reducing layer count). Ready-to-use presets are also included in [`stackups/`](stackups/).
- **Direct `.PcbDoc` & `.SchDoc` Placement + One-Click Library Management:** Use **Add to Library**, **Add to Library and Place**, **Place** (works directly on both `.SchDoc` schematics and `.PcbDoc` layouts with fast single-footprint extraction, 3D STEP body, real schematic designator, and clean silkscreen sizing), **Re-import**, **Remove from Library**, **★ Favorites**, category filtering inside **`LCSC.IntLib`**, or **Edit Library** to customize `LCSC.SchLib` / `LCSC.PcbLib` with atomic background compilation, font-table merging, and automatic rollback. Supported 8-size chip resistors and MLCCs (`01005`–`2512`) reuse bundled reflow footprints and nominal STEP bodies.
- **Adaptive layout, themes & shortcuts:** Side-by-side adaptive product photo and live JLCPCB stock/pricing tiers, resizable CAD preview splitter, pagination pinned cleanly under the parts list, **Dark / Light** themes, and Altium-style keyboard shortcuts.

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+F` | Focus catalog search box |
| `↑` / `↓` | Navigate parts list |
| `3` | Animate from 2D footprint to 3D view (when ready `✓`) |
| `2` | Animate from 3D view back to 2D footprint |
| `C` | Cycle 3D component body transparency (`100%` / `45%` / `0%`) |
| `P` | Cycle 3D PCB substrate transparency (`100%` / `45%` / `0%`) |
| `M` | Open large 2D Footprint Measure Tool (`Esc` cancels active measure, `Delete` clears) |

## Quick Install (Recommended)

1. Download **`LCSC-Workbench-vX.Y.Z-beta-Setup.exe`** from [Releases](https://github.com/ufuksimsek/lcsc-workbench/releases) *(do not download GitHub's "Source code (zip)" archive unless building from source)*.
2. Close Altium Designer and **double-click `LCSC-Workbench-vX.Y.Z-beta-Setup.exe`**.
   - Clean graphical installer — no ZIP extraction or command line required.
   - Auto-detects your Altium Designer installation and profile (`AD26`, `ADAgile`, etc.) and verifies required .NET 8 / WebView2 SDK assemblies.
   - Lets you pick your visible library output folder (default: `C:\Users\<you>\LCSC-Workbench-Library`) with a Browse dialog.
   - Detects existing Python 3.13+, Node.js 20+, and `npnp.exe` — automatically downloading & installing any missing tools into your user folder (with SHA256 verification for Node.js 22 LTS and pinned `npnp v3.1.0`, no administrator privileges required).
   - Supports safe in-place updates and registers in Windows **Apps & Features** for one-click uninstall (your libraries and favorites are always preserved).
3. Start Altium Designer and click **LCSC Workbench** next to **Help** (or open it from **Panels**).

Alternatively, you can download the portable **`LCSC-Workbench-vX.Y.Z-beta.zip`** archive, extract it, and double-click **`Install.cmd`** (or **`Uninstall.cmd`** to remove).

### Command-Line Install (PowerShell)

For scripted or custom installations:

```powershell
# Read-only preflight check
.\Install.cmd -Preflight

# Print a copy-pasteable diagnostics report for bug reports
.\Install.cmd -Doctor

# Automatic install including missing user-scope Python 3.13 / Node.js 22 / npnp
.\Install.cmd -Install -Bootstrap

# Install with an existing npnp.exe
.\Install.cmd -Install -NpnpPath 'C:\Tools\npnp.exe'

# Upgrade an existing installation in place (keeps catalog and libraries)
.\Install.cmd -Upgrade

# Catalog & previews only (no Node.js / npnp required)
.\Install.cmd -Install -CatalogOnly

# Try on an untested Altium Designer version
.\Install.cmd -Install -AllowUntestedAltium
```

Additional flags: `-AltiumExe`, `-ExtensionsDir`, `-PythonExe`, `-NodeExe`, `-LibraryDir`, `-FootprintsPath`, `-DataRoot`.

## Getting Started

1. Open the **LCSC Workbench** panel in Altium Designer — live JLCPCB search and category browsing work immediately with no catalog download required.
2. Open any `SchDoc`, search **C25804** (10 kΩ 0603 resistor), and click **Add to Library and Place**.
3. Star frequently used parts to access them anytime in **★ Favorites**, or use **LCSC.IntLib** to **Place**, **Re-import**, or **Remove from Library**.
4. Click **Edit Library** to customize symbols in `LCSC.SchLib` or footprints in `LCSC.PcbLib`, save, and use **Place** — Workbench compiles and applies your changes automatically.

Use Altium's **Update From PCB Libraries** workflow to push footprint geometry edits to boards that already contain placed components ([Altium guide](https://www.altium.com/documentation/altium-designer/pcb/placing-components/updating-footprints-libraries)).

## Compatibility

| Altium Designer Version | Platform | Status |
|---|---|---|
| **26.x** (Standard & Agile) | .NET 8 + WebView2 | Supported |
| **25.x and older** | .NET Framework | Unsupported (incompatible SDK runtime) |

## Build From Source & Contribute

Contributions, bug reports, and testing on additional Altium Designer versions are very welcome! See **[CONTRIBUTING.md](CONTRIBUTING.md)** for the full architecture, dev workflow (`Dev-Deploy.ps1`), and PR guidelines.

```powershell
# Run tests (no Altium installation required)
python -m unittest discover -s tests\python -v
npm ci --prefix integration\Library\StandardPassives --ignore-scripts
node --test tests\node\*.test.cjs

# Build distributable Setup.exe, portable ZIP, and SHA256 checksums
powershell -ExecutionPolicy Bypass -File .\Build-Package.ps1 -OutputDirectory .\artifacts
```

## Troubleshooting & Support

- Backend error logs: `%LOCALAPPDATA%\LCSCWorkbench\Beta\backend.log`
- Library worker logs: `%LOCALAPPDATA%\LCSCWorkbench\Beta\integration\ipc\intlib-queue\updates.log`

Please open a [GitHub Issue](https://github.com/ufuksimsek/lcsc-workbench/issues) with your Altium version, Workbench version, `npnp` version, LCSC part code, and the relevant log excerpt.

## License

Original Workbench code and installer scripts are free, open-source software licensed under the [MIT License](LICENSE), provided **"as is"** without warranty of any kind. This project is developed and distributed on a non-commercial, community basis. Third-party tools and dependencies retain their own licenses — see [THIRD-PARTY.md](THIRD-PARTY.md) and [USAGE.txt](USAGE.txt).
