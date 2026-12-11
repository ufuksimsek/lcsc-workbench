# Changelog

All notable changes to **LCSC Workbench for Altium Designer** are documented here.

## v0.1.19-beta

### Added
- **JLCPCB Design Rules Studio (`.RUL`) & One-Click `Apply to Active PCB` (`backend/jlcpcb_rules.py`, `panel/PcbRuleApplier.cs`, `rules/`)**: context-sensitive **PCB Rules** toolbar button (visible only when a `.PcbDoc` is active) with official JLCPCB capability presets (1L/2L/4L/6+L, 1–4.5 oz outer copper, 0.5–2 oz inner copper, Recommended / Standard Min / Fine Pitch, Green vs Black/White soldermask, CNC Routed vs V-Cut edge), 4-tab editable rule studio (`Electrical` with live 7×7 Clearance Matrix preview, `Routing & Vias`, `Plane & Mask`, `Manufacturing`), live `mm ↔ mil` conversion, hard-minimum DFM warnings, `.RUL` / preset pack export, and direct board application with `Ctrl+Z` undo and optional full rule replacement.
- **JLCPCB Live Layer Stackup Studio (`.stackup`) & Direct `Apply to Active PCB` (`backend/jlcpcb_stackup.py`, `panel/PcbStackupApplier.cs`, `stackups/`)**: context-sensitive **Stackup** toolbar button (visible on `.PcbDoc` and Layer Stack Manager tabs) that queries JLCPCB's live impedance stackup templates (4L–16L) alongside standard 2L FR-4 (`0.4–2.0 mm`), merges consecutive prepreg/core layers with thickness-weighted `Dk`, names copper layers **`L1, L2, L3...`**, allows toggling inner layers between `Signal` and `Plane`, exports native `.stackup` files/packs, and applies directly to the active PCB via Altium's Layer Stack Manager engine with a **layer-reduction safety confirmation** when moving to fewer copper layers.
- **Fast Direct `.PcbDoc` Footprint Placement (`integration/altium-bridge/WorkbenchHost.pas`, `update-intlib.cjs`, `merge-libraries.cjs`)**: clicking **Place** or **Add to Library and Place** while a `.PcbDoc` is active places the footprint (with 3D STEP body, real schematic designator such as `R?`/`C?`/`U?`/`IC?`, and JLCPCB-compliant `32 mil / 6 mil` silkscreen text) directly onto the PCB cursor by extracting only the target footprint into a lightweight temporary `.PcbLib`.
- **`*` Wildcard Search, Part Code Sorting & `LCSC.IntLib` Category Filter**: supports `*` wildcards on MPNs and LCSC `C` codes (`24LC*`, `*ZGT6`, `STM32*ZGT6`, `C73016*`), adds **Part Code A→Z / Z→A** sorting, and adds category filtering inside the **`LCSC.IntLib`** tab.

### Fixed
- **Missing component stream after editing `LCSC.SchLib` in Altium (fixes #1)**: `merge-libraries.cjs` now sanitizes all OLE-forbidden characters (`\ / : * ? " < > | !`) in schematic section keys, matches `SectionKeys` case-insensitively, falls back to scanning `Data` streams' `LIBREFERENCE` records, and writes clean CFB containers on both merge and remove so symbols containing `*` (e.g. `2.54-1*6__C5156615`) survive manual Altium library edits.
- **COM `Member not found` error on panel open (`panel/WorkbenchForm.cs`)**: replaced managed `RegisterNotificationHandler` registration with lightweight focus and timer document-context tracking.

## v0.1.18-beta

### Added
- **Graphical Windows Setup Wizard (`LCSC-Workbench-v0.1.18-beta-Setup.exe`)**: single-file self-contained WinForms installer with embedded payload, Altium profile selector, library output folder chooser, automatic dependency detection/installation, and upgrade/uninstall support.
- **Dynamic quick filters across all 697 JLCPCB subcategories**: live attribute discovery, natural physical unit sorting, instant non-blocking facet popups with background pre-warming, and live `Apply (N)` match count preview.
- **Standardized 2-pin passive schematic symbols**: configurable in Settings (`IEC Rectangle`, `IEEE Zigzag`, or `Original from LCSC / EasyEDA`) with `300 mil` / `400 mil` size options, crisp `LineWidth=1` plates, automatic geometric polarity detection for electrolytic capacitors, and WYSIWYG 2D symbol preview.
- **Inline editable schematic designator**: displays the default LCSC/EasyEDA designator (`U?`, `IC?`, `R?`, `C?`, `J?`, etc.) with inline preset editing before import.
- **Altium-style detailed 2D footprint & Measure Tool (`M`)**: dark PCB preview with green courtyard, purple soldermask expansion, colored copper pads + drills + pad pin numbers, yellow silkscreen, magenta 3D body hatch, Pin 1 dot, CAD-aligned adaptive grids (`mm` + `mil`), inline zoom/pan, and a full-size Measure dialog (`M`) with magnetic snapping to pad centers/edges/corners/holes/origin.
- **Bidirectional Symbol ↔ 2D & 3D Cross-Probing + `Pins (N)` inspector**: hover or click pins/pads in Symbol, 2D Footprint, or 3D PCB (with thick vivid neon 3D frame and X-ray visibility under IC bodies) to cross-probe live across views.
- **Animated 2D ↔ 3D transitions, instant background 3D preloading & shortcuts**: silent background 3D + STEP WASM preloading with spinner → green checkmark ready indicator on `3D(3)`, smooth spherical camera transitions, 3-level `Comp.(C)` and `PCB(P)` transparency controls, and Altium-style `2` / `3` / `C` / `P` / `M` hotkeys.
- **UI polish**: side-by-side adaptive product photo & pricing layout, and catalog pagination pinned cleanly under the parts list.

### Fixed
- **EasyEDA 3D `HTTP 403 Forbidden` errors**: migrated 2D footprint/designator extraction to `/svgs` (zero extra requests while browsing) and 3D model downloads to the official EasyEDA Pro API (`pro.easyeda.com` + `modules.easyeda.com`, with OBJ and STEP fallback).
- **`LCSC.IntLib` 3D preview (`No 3D model available`)**: reads compiled `.PcbLib` directly from `LCSC.IntLib`'s embedded `/PCBLib/N.pcblib` stream with automatic EasyEDA fallback.
- **Legacy library removal & duplicate footprints**: auto-consolidates legacy multi-file `LCSC.LibPkg` before remove/re-import and reuses shared PCB footprints in `merge-libraries.cjs` instead of failing with `Duplicate PCB footprint`.

## v0.1.17-beta

### Added
- **Pure Live JLCPCB Catalog (`backend/jlcpcb_live.py`, `backend/categories.json`)**: replaced the 500 MB offline `jlcparts` archive and ~1.3 GB local SQLite database with direct live JLCPCB catalog queries backed by a 23 KB category taxonomy (`44` families, `697` subcategories) and lightweight local `parts_cache.json` + live `batch_stock` overlay for `★ Favorites` and `LCSC.IntLib`.
- **`In stock only` filter toggle**: enabled by default (persisted in `localStorage`) and wired directly to JLCPCB's live `stockFlag`; `Basic only` defaults to unchecked.
- **3D preview with PCB & footprint (`cad_preview.py`, `update-intlib.cjs`, `viewer.mjs`)**: renders a 1.6 mm PCB substrate with real drilled holes, ENIG gold SMD/through-hole pads, plated barrels, and true-width silkscreen directly underneath both live EasyEDA `.obj` models (with accurate `c_rotation`, `z`, and outline-center alignment) and installed Altium `.PcbLib` STEP models.
- **Inline Footprint 3D/2D toggle & bright interactive viewer (`panel.js`, `viewer.mjs`)**: moved the `3D`/`2D` switch inside the Footprint pane so Symbol stays visible alongside 3D, enabled rotate/pan/zoom/double-click reset on a bright studio backdrop (`#f0f3f7`), and added a draggable `#cad-splitter` bar to resize the CAD preview height.

### Changed
- **Faster `Add to Library and Place`**: merged `ApplyWorkbenchLibrary` + `PlaceLibraryComponent` into a single Altium script invocation when placing immediately, added a fast Python `FSCTL_SET_REPARSE_POINT` NTFS junction swap helper (`retarget-junction.py` with PowerShell fallback), and tightened IPC polling to 50 ms.
- **Dev deploy 3D bundling (`Dev-Deploy.ps1`)**: automatically builds and deploys `preview3d/viewer.js` via `esbuild` alongside backend, bridge, and UI edits.
- **Removed offline catalog UI & personal contact links**: simplified toolbar/refresh controls (`↻` clears live cache and refreshes immediately) and removed `support.json` / personal contact footer links.

### Fixed
- **Double-compile bug on library add/remove (`update-intlib.cjs`)**: updates published `LCSC.IntLib` timestamps strictly after source writes and rollbacks so Altium no longer triggers a redundant second compile.
- **Altium launch safety (`update-intlib.cjs`)**: guards script dispatch against cold-booting extra `X2.exe` instances if Altium Designer is not running.
- **EasyEDA 3D orientation & stale `c_origin` handling (`cad_preview.py`, `viewer.mjs`)**: fixed sideways OBJ rotation and uses `SVGNODE.childNodes` outline centers when EasyEDA `c_origin` metadata is stale.

## v0.1.16-beta

### Added
- **Live JLCPCB catalog mode by default (`backend/jlcpcb_live.py`)**: queries JLCPCB's live SMT component catalog (`selectSmtComponentList/v2`) directly for category browsing, search, `Basic only`, `Package`, `Manufacturer`, `JLCPCB class`, `Stock ↓`, and `Price ↑` sorting so part counts, ordering, stock levels, and newly stocked parts match `jlcpcb.com/parts` 1:1.
- **Live batch stock overlay for local parametric queries**: when using numeric/unit range filters, value/tolerance filters, custom attribute facets, or `★ Favorites`, visible page stock and unit prices are refreshed in a single batch request against EasyEDA's `getSmtPartInfo` endpoint and synced back into the local SQLite cache (with automatic offline fallback).
- **Direct Altium import & datasheet support for live-only parts**: parts returned from live JLCPCB that are not yet present in the local `jlcparts` snapshot can be added to `LCSC.IntLib` and have their datasheets opened seamlessly.
- **Live status & subcategory count sync (`panel.js`)**: displays `Live JLCPCB stock` / `Local filters · Live JLCPCB stock` / offline fallback status in the footer and updates subcategory dropdown counts to match live totals.

### Fixed
- **Local catalog category recovery & consolidation (`backend/catalog.py`)**: merges legacy/translated duplicate parent categories (`Power Supply Chip`, `ADC/DAC/Data Conversion`, `Triode/MOS Tube/Transistor`, etc.), recovers ~95% of parts previously stuck under `Uncategorized` and `Global Sourcing Parts` from description suffixes and attributes, backfills passive values (`Resistance` / `Capacitance` / `Inductance`), and migrates existing local SQLite databases automatically.
- **Non-ASCII & HTML-entity symbol names in Altium imports (`normalize-export.cjs`, `altium.py`)**: strips HTML entities and non-ASCII characters from `LIBREFERENCE`, preserves `SectionKeys` links, and writes normalized `.SchLib` files atomically.
- **Recommended filters for `Data Acquisition` (`category_filters.py`)**: maps `Data Acquisition` to the converter filter profile.
- **Developer deploy target auto-detection (`Dev-Deploy.ps1`)**: resolves the active installed `DataRoot` from `backend.json` automatically when `-DataRoot` is omitted.

## v0.1.15-beta

### Added
- **One-click installer (`Install.cmd` / `Uninstall.cmd`)**: bypasses Windows PowerShell execution policy automatically, detects Altium Designer installations/profiles (`AD26`, `ADAgile`), verifies .NET 8 / WebView2 SDK assemblies, lets you pick a visible library output folder (`-LibraryDir`, default `%USERPROFILE%\LCSC-Workbench-Library`), auto-detects Python 3.13+, Node.js 20+, and `npnp.exe`, and can optionally bootstrap missing user-scope tools (with SHA256 verification for Node.js 22 LTS and pinned `npnp v3.1.0`, no admin required).
- **In-place upgrade (`-Upgrade`) and diagnostics (`-Doctor`)** in `Install.ps1`, plus `-AllowUntestedAltium`, `-Preflight`, and `-CatalogOnly`.
- **First-run catalog banner, live progress bar & refresh age**: prominent **Download Full Catalog** banner on fresh/sample installs, real-time progress bar (MB/s and percentage across download, verification, and FTS5 indexing), and relative last-refreshed indicator (`Updated 3 days ago`).
- **Multi-part 2D symbol preview**: detects `docType=2` & `docType=6` sub-parts, filters empty EasyEDA container SVGs, and adds a `Symbol · N parts` `‹ A (1/N) ›` switcher.
- **Unit price display & `Price ↑` sorting**: extracts lowest-quantity unit price from JLCParts pricing tiers, auto-migrates existing SQLite catalogs, displays unit price in part rows, and adds `Price ↑` sort option.
- **★ Favorites tab**: star frequently used parts from details or context menu and browse them in the dedicated `★ Favorites` tab.
- **Library management**: **Remove from Library**, one-click **Re-import** from EasyEDA, **Out of stock** badges in the `LCSC.IntLib` tab, and **Settings → Open** button to open the compiled library folder in Explorer.
- **Light / Dark theme**: switchable under **Settings → Panel theme**.
- **UI polish**: one-click **Copy** button for LCSC codes in part details, `↑`/`↓` keyboard navigation in the parts list, immediate `PCB model` refresh after adding a part, and image load error fallback.
- **Extended parametric footprint generator (`footprints/generate.py --extended`)**: adds LED (`0603`/`0805`), `SOD-123`, `SOD-323`, `SMA`, and `SOT-23` profiles.
- **Contributor & CI tooling**: `CONTRIBUTING.md`, `Dev-Deploy.ps1`, GitHub Issue templates, Python `unittest` + Node `node:test` suites, and GitHub Actions CI workflow.
- **Rolling backend diagnostics log**: captures Python backend `stderr` into `%LOCALAPPDATA%\LCSCWorkbench\Beta\backend.log`.

### Fixed
- **3D preview colors & lighting (`viewer.mjs`)**: parses EasyEDA inline `.obj` materials (`newmtl`/`Kd`/`Ks`/`d`/`endmtl`), converts sRGB colors properly (`SRGBColorSpace`), and adds `RoomEnvironment` PBR lighting + `ACESFilmicToneMapping`.
- **`Edit Library` font compatibility (`merge-libraries.cjs`)**: merges differing schematic font tables and remaps `FONTID` references automatically instead of rejecting imports after font edits in Altium.
- **Short-query responsiveness (`panel_backend.py` / `catalog.py`)**: interrupts superseded SQLite search queries via `db.interrupt()`.
- **`npnp 3.x` compatibility (`normalize-export.cjs`)**: supports both `npnp 1.2.x` (`__CODE`) and `npnp 3.1.0` exports, verifying LCSC code parameters & footprint links and normalizing `LIBREFERENCE` to `<ref>__<CODE>`.
- **4pt schematic font bug from `npnp 3.1.0`**: automatically upgrades `SIZE1=4` to Altium's standard `SIZE1=10` in both `normalize-export.cjs` and `merge-libraries.cjs`.
- **Altium Designer Agile (`26.x`) support**: handles `Altium Designer Agile {...}` profile paths and treats `CompileWorkbenchLibrary` as successful when `LCSC.IntLib` is freshly produced even if `DM_Compile` returns `False`.
- **Inductors & non-standard passives**: inductors, electrolytic/tantalum capacitors, arrays, and non-standard chip sizes now fall back cleanly to EasyEDA footprints instead of failing with `No standard PCB model is mapped`.
- **Stale lock recovery & revision pruning**: `update-intlib.cjs` automatically recovers `worker.lock`/`place.lock` left by dead PIDs and keeps the active + 5 newest revisions under `.intlib-builds` and `PublishedIntLib`.
- **PowerShell `Restricted` policy**: `update-intlib.cjs` invokes `retarget-junction.ps1` with `-ExecutionPolicy Bypass`.
- **3D STEP preview performance**: reuses a warm OCCT WASM Web Worker across consecutive 3D previews instead of re-initializing WASM on every click.
- **Packaging safety guard**: `Build-Package.ps1` refuses to archive any third-party/Altium DLL, `.pdb`, `.log`, or config file.

## v0.1.14-beta

- Initial public beta release of LCSC Workbench for Altium Designer 26.2.
