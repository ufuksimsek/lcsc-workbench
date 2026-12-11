# Contributing to LCSC Workbench

Thank you for your interest in contributing to **LCSC Workbench for Altium Designer**!

## Architecture Overview

LCSC Workbench is split into four small, decoupled layers:

```text
Altium Designer (C# .NET 8 Plugin: panel/Plugin.cs, panel/WorkbenchForm.cs, PcbRuleApplier.cs, PcbStackupApplier.cs)
  └── Embedded WebView2 UI (panel/ui/*, panel/preview3d/*)
        │  JSON messages over window.chrome.webview
        ▼
Python 3.13+ Backend (backend/panel_backend.py)
  ├── catalog.py / jlcpcb_live.py / categories.json (Live JLCPCB search + lightweight cache)
  ├── cad_preview.py (EasyEDA 2D SVG sanitization, footprint geometry & 3D OBJ fetch)
  ├── jlcpcb_rules.py / jlcpcb_stackup.py (JLCPCB .RUL design rules & live .stackup generator)
  └── altium.py (library workflow orchestration & npnp invocation)
        │  subprocesses + queue files in %LOCALAPPDATA%\LCSCWorkbench\Beta\integration\ipc
        ▼
Node.js 20+ Library Worker (integration/Library/StandardPassives/)
  ├── normalize-export.cjs (validates & normalizes npnp 1.2.x / 3.x exports)
  ├── standardize-passive.cjs (two-pin passive symbol standardization)
  ├── merge-libraries.cjs (OLE/CFB binary SchLib & PcbLib merging)
  ├── retarget-junction.py / retarget-junction.ps1 (atomic NTFS junction swap for Current\LCSC.IntLib)
  └── update-intlib.cjs (staging, compilation trigger, validation, rollback & retention)
        │  file-based IPC via X2.exe -RScriptingSystem:RunScript(...)
        ▼
Altium DelphiScript Host Bridge (integration/altium-bridge/WorkbenchHost.pas)
  ├── CompileWorkbenchLibrary
  ├── ApplyWorkbenchLibrary
  └── PlaceWorkbenchPart
```

## Development Setup

### Prerequisites
- Windows with Altium Designer 26.x (.NET 8 / WebView2)
- Python 3.13+
- Node.js 20+ (with npm)
- .NET 8 SDK (only needed when editing `panel/*.cs`, `installer/*.cs`, or building the release `Setup.exe` / ZIP)
- [ref42/npnp](https://github.com/ref42/npnp/releases) CLI (tested with 1.2.0 and 3.1.0)

Install the library worker dependencies once in your clone to run Node tests locally:

```powershell
npm ci --prefix integration\Library\StandardPassives --ignore-scripts
```

## Running Tests

All tests use built-in standard libraries (Python `unittest` and Node `node:test`) with zero external test dependencies and no Altium installation required:

```powershell
# Python tests (filters, catalog search, SVG sanitizer, passive routing)
python -m unittest discover -s tests\python -v

# Node tests (npnp export normalization, CFB merging, stale lock recovery)
node --test tests\node\*.test.cjs
```

## Fast Local Iteration

After installing once via `Install.cmd` or `Install.ps1`, you do **not** need to rebuild the full ZIP to test Python, Node, DelphiScript, or UI changes:

```powershell
powershell -ExecutionPolicy Bypass -File .\Dev-Deploy.ps1
```

`Dev-Deploy.ps1` copies your local `backend/`, `integration/`, and `panel/ui/` edits straight into the installed Altium workspace, bundles `panel/preview3d/viewer.mjs` into `viewer.js` via `esbuild`, and stops any running `panel_backend.py` so the next click in the panel loads your changes immediately (no Altium restart needed).

If you modified C# files (`panel/*.cs`), close Altium and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\Dev-Deploy.ps1 -RebuildPanel
```

## Building a Release Package

```powershell
powershell -ExecutionPolicy Bypass -File .\Build-Package.ps1 -OutputDirectory .\artifacts
```

This compiles `LCSCWorkbenchPanel.dll`, bundles the Three.js + OCCT 3D preview (`viewer.js`), packages `LCSC-Workbench-v*.zip`, embeds it into the single-file graphical `LCSC-Workbench-v*-Setup.exe`, and generates `.sha256` checksums for both artifacts.

## Guidelines for Pull Requests

1. **Keep changes focused** and include unit tests under `tests/python/` or `tests/node/` for any filter, parser, catalog, or CFB binary library logic.
2. **Preserve security boundaries**:
   - Keep the strict CSP in `panel/ui/index.html` and origin/host allowlists in `panel/WorkbenchForm.cs`.
   - Never execute untrusted scripts in EasyEDA SVGs or allow path traversal in `WorkbenchHost.pas` / `update-intlib.cjs`.
3. **Preserve user data safety**: library updates must always stage, validate, and support rollback without corrupting `LCSC.SchLib`, `LCSC.PcbLib`, or `LCSC.IntLib`.
4. **Logs for bug reports**: when diagnosing issues, check:
   - `%LOCALAPPDATA%\LCSCWorkbench\Beta\backend.log`
   - `%LOCALAPPDATA%\LCSCWorkbench\Beta\integration\ipc\intlib-queue\updates.log`
