# LCSC Workbench for Altium Designer

LCSC Workbench is a dockable Altium Designer panel that helps you find JLCPCB assembly parts and use them in a local Altium library. The v0.1.14 beta was tested with Altium Designer 26.2.0.7 on Windows.

## What works

- Browse a paginated JLCParts stock catalog and search by LCSC code, manufacturer part number, description, and product specifications.
- Filter by category, package, manufacturer, and electrical specifications. Numeric ranges normalize units such as 0.1 W and 100 mW. **Basic only** limits results to JLCPCB Basic parts. Workbench remembers filters by category.
- Check live inventory and price tiers, browse product photos, and open available datasheets. The CAD preview shows EasyEDA 2D drawings and offers an interactive 3D view when a model is available. Added parts use the saved local model in the 3D view.
- Right-click a catalog part and choose **Show in Category** to open its page with the part selected. Use the same menu for **Add to Library**, **Add to Library and Place**, or **Place**.
- Edit one local library project with **Edit Library → Save → Place**. Workbench builds and applies the integrated library in the background. Supported chip resistors and MLCCs reuse bundled footprints and nominal STEP models.

## Install

You need Windows, Altium Designer 26.2, Python 3.13 or later with SQLite FTS5, and the Microsoft Edge WebView2 Runtime. Library import and placement also require Node.js 20 or later with npm and the Windows build of the separately distributed [Ref42 npnp CLI](https://github.com/ref42/npnp/releases). The library workflow was tested with npnp 1.2.0.

1. Download and extract the beta ZIP. The companion `.sha256` file records the archive checksum.
2. Open PowerShell in the extracted folder and run `.\Install.ps1` for a read-only preflight. For a custom Altium installation or multiple profiles, supply `-AltiumExe` or `-ExtensionsDir`.
3. Close Altium and run the appropriate command under the Windows account that runs Altium. If Windows denies writes to ProgramData, open PowerShell as administrator under that account.

   Catalog and previews

   ```powershell
   .\Install.ps1 -Install
   ```

   Catalog, library import, and placement

   ```powershell
   .\Install.ps1 -Install -NpnpPath 'C:\Tools\npnp.exe'
   ```

   The installer downloads locked npm dependencies for library integration. Workbench uses its included footprints by default.

4. Start Altium. Choose **LCSC Workbench** next to **Help** or from **Panels** after opening the panel once.

A fresh workspace opens with a three-part sample catalog with illustrative stock counts. Search for **C25804**, **C2040**, or **C655266**. Choose **Refresh catalog** to review the download size and available space, then confirm to download the full catalog and build the local search indexes. Inventory and CAD previews depend on the upstream services and item availability.

## Test library import and editing

1. Open a scratch `SchDoc` and search the sample catalog for **C25804**, a 10 kΩ 0603 resistor.
2. Choose **Add to Library and Place**. Click the schematic to place it, or press **Esc** to exit. Try a second part and confirm both appear in the **LCSC.IntLib** tab.
3. Select **Edit Library**. Edit a symbol in `LCSC.SchLib` or a footprint in `LCSC.PcbLib`, then save the file. Return to a `SchDoc` and choose **Place** from Workbench. Workbench waits for pending saved changes before it starts placement.
4. To test re-import compatibility, save `LCSC.SchLib` in Altium and add another part. If the source editor tabs are open, save and close them before adding a part.

Use Altium’s **Update From PCB Libraries** workflow to apply geometry changes to footprints already placed on a board. [Altium guide](https://www.altium.com/documentation/altium-designer/pcb/placing-components/updating-footprints-libraries)

## Settings, upgrade, and uninstall

Use **Settings** to select the library output folder before the first import. Workbench displays the compiled file path and lets you optionally choose a custom folder for standard footprints.

For an upgrade, close Altium, uninstall the existing extension, and install the new ZIP using the same data folder. Supply the same `-DataRoot` if you use a custom workspace. The uninstall command removes the launcher and extension registration and retains the catalog and library files.

```powershell
.\Install.ps1 -Uninstall
```

## Build from source

Use the .NET 8 SDK, Python 3.13 or later, Node.js 20 or later with npm, and an Altium Designer 26.2 installation with the referenced assemblies.

```powershell
.\Build-Package.ps1 -OutputDirectory .\artifacts
```

## Support and license

For support or feedback, share your Altium version, Workbench version, LCSC part code, and exact error message. Contact options are also available under **Settings → Support & Feedback**. [Contact Ufuk Şimşek](mailto:ufuuksimsek@gmail.com) · [LinkedIn](https://www.linkedin.com/in/ufuk-simsek/)

Original Workbench code and the installer are available under the [MIT License](LICENSE). Dependencies retain their respective licenses. See [Third-party notices](THIRD-PARTY.md) and the [Usage guide](USAGE.txt).
