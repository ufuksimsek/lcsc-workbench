# LCSC Workbench for Altium Designer

LCSC Workbench is a **free, non-commercial, unofficial open-source** dockable panel for Altium Designer that lets you search the JLCParts / LCSC catalog, inspect specs and 2D/3D previews, and import & place components directly into a local Altium Integrated Library (`LCSC.IntLib`).

> **Disclaimer:** This is an independent, non-profit community project. It is **not affiliated with, sponsored by, or endorsed by** Altium Limited, JLCPCB, LCSC, or EasyEDA. All product names and trademarks belong to their respective owners. Release archives contain **no** Altium SDK DLLs, license files, or vendor libraries.

Tested on Windows with **Altium Designer 26.2** and **Altium Designer Agile 26.8**, and with **[ref42/npnp](https://github.com/ref42/npnp/releases) 1.2.x and 3.1.x**.

## Features

- **Live JLCPCB catalog search & sorting:** Queries JLCPCB's live SMT component catalog directly — zero 500 MB database downloads required. Part counts, stock numbers, unit prices, and newly stocked parts match `jlcpcb.com/parts` 1:1. Supports sorting by **Stock ↓**, **Price ↑**, **Price ↓**, and **Stock ↑**, with automatic cancellation of superseded queries and `↑`/`↓` keyboard navigation.
- **Category browsing, live filters & ★ Favorites:** Browse all JLCPCB categories and subcategories, filter by **Basic only**, **Package**, **Manufacturer**, and **JLCPCB class**, and save per-category filters. Includes a dedicated **★ Favorites** tab backed by a tiny local JSON metadata cache and live stock refresh.
- **Live stock, pricing, photos & 2D/3D CAD previews:** Live JLCPCB stock/price tiers, one-click LCSC code **Copy**, product photos, datasheets, multi-part EasyEDA 2D symbol drawings (`Part A / B / C` switcher), and interactive full-color 3D preview (Three.js PBR + `RoomEnvironment` + warm OCCT WASM STEP & EasyEDA OBJ).
- **One-click library management & placement:** Use **Add to Library**, **Add to Library and Place**, **Place**, **Re-import** (fresh EasyEDA refresh), **Remove from Library**, or **Show in Category**. Installed parts that go out of stock in the catalog snapshot are highlighted in the **LCSC.IntLib** tab.
- **Safe local library editing & visible folder:** Choose a visible library output folder during install (default: `%USERPROFILE%\LCSC-Workbench-Library`) and open it anytime via **Settings → Open**. Click **Edit Library** to edit `LCSC.SchLib` or `LCSC.PcbLib` and save — Workbench compiles and swaps `LCSC.IntLib` atomically in the background with automatic rollback, font-table merging, and revision pruning. Supported 8-size chip resistors and MLCCs (`01005`–`2512`) reuse bundled reflow footprints and nominal STEP bodies; inductors, polarized capacitors, arrays, and other passives import cleanly using EasyEDA footprints.
- **Light & Dark themes + instant refresh:** Switch between **Dark** and **Light** themes in **Settings**, and click **↻** anytime to clear the short-lived query cache and pull fresh live JLCPCB stock.

## Quick Install (Recommended)

1. Download and extract the release ZIP from [Releases](https://github.com/ufuksimsek/lcsc-workbench/releases).
2. Close Altium Designer and **double-click `Install.cmd`**.
   - Bypasses Windows PowerShell execution policy automatically.
   - Auto-detects your Altium Designer installation and profile (`AD26`, `ADAgile`, etc.) and verifies required .NET 8 / WebView2 SDK assemblies.
   - Lets you choose a visible library output folder (default: `C:\Users\<you>\LCSC-Workbench-Library`) instead of hiding `LCSC.IntLib` inside `AppData`.
   - Detects existing Python 3.13+, Node.js 20+, and `npnp.exe` — and can optionally download & install any missing tools into your user folder (with SHA256 verification for Node.js 22 LTS and pinned `npnp v3.1.0`, no administrator privileges required).
   - Supports safe in-place upgrades when an older version is already installed.
3. Start Altium Designer and click **LCSC Workbench** next to **Help** (or open it from **Panels**).

To uninstall at any time, close Altium and double-click **`Uninstall.cmd`** (your catalog and libraries are preserved).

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

## Tested Altium Versions

| Altium Designer Version | Platform | Status | Notes |
|---|---|---|---|
| **26.2.0.7** | .NET 8 + WebView2 | Verified | Primary development target |
| **Agile 26.8.1.50** | .NET 8 + WebView2 | Verified | Auto-detected profile & `DM_Compile` handling |
| **Other 26.x** | .NET 8 + WebView2 | Experimental | Supported by installer; feedback welcome |
| **25.x and older** | .NET Framework | Unsupported | Incompatible SDK runtime; blocked at preflight |

## Build From Source & Contribute

Contributions, bug reports, and testing on additional Altium Designer versions are very welcome! See **[CONTRIBUTING.md](CONTRIBUTING.md)** for the full architecture, dev workflow (`Dev-Deploy.ps1`), and PR guidelines.

```powershell
# Run tests (no Altium installation required)
python -m unittest discover -s tests\python -v
npm ci --prefix integration\Library\StandardPassives --ignore-scripts
node --test tests\node\*.test.cjs

# Build a distributable release ZIP
powershell -ExecutionPolicy Bypass -File .\Build-Package.ps1 -OutputDirectory .\artifacts
```

## Troubleshooting & Support

- Backend error logs: `%LOCALAPPDATA%\LCSCWorkbench\Beta\backend.log`
- Library worker logs: `%LOCALAPPDATA%\LCSCWorkbench\Beta\integration\ipc\intlib-queue\updates.log`

Please open a [GitHub Issue](https://github.com/ufuksimsek/lcsc-workbench/issues) with your Altium version, Workbench version, `npnp` version, LCSC part code, and the relevant log excerpt.

## License

Original Workbench code and installer scripts are free, open-source software licensed under the [MIT License](LICENSE), provided **"as is"** without warranty of any kind. This project is developed and distributed on a non-commercial, community basis. Third-party tools and dependencies retain their own licenses — see [THIRD-PARTY.md](THIRD-PARTY.md) and [USAGE.txt](USAGE.txt).
