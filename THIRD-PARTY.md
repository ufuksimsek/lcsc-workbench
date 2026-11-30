# Third-party sources

The MIT License in this project covers original Workbench code and the installer. The tools and assets below retain their own licenses. Workbench uses Open CASCADE Technology to tessellate STEP files for the 3D preview.

| Dependency | Usage and distribution |
|---|---|
| [npnp by Ref42](https://github.com/ref42/npnp) | Optional symbol and footprint exporter. Obtain the binary separately and follow its applicable license. |
| [JLCParts](https://github.com/yaqwsx/jlcparts) | Workbench builds its SQLite catalog locally from the upstream archive after user confirmation. |
| [EasyEDA](https://easyeda.com/) and [LCSC](https://www.lcsc.com/) | Previews, part information and linked datasheets are accessed at runtime. Vendor CAD libraries, photos and PDFs are excluded from the ZIP. |
| [altium-monkey](https://github.com/wavenumber-eng/altium_monkey) | Used by the optional development generator to write Workbench-designed PcbLib files. The Python package is excluded from the beta and is unnecessary for installing or using the bundled footprints. |
| [Altium Designer SDK](https://www.altium.com/documentation/altium-developer-center/altium-designer/sdk) and Microsoft WebView2 | Build and runtime references from the local Altium installation. The SDK and runtime DLLs are excluded from the ZIP. |
| [cfb](https://www.npmjs.com/package/cfb), adler-32 and crc-32 | npm installs the locked versions when configuring library integration. |
| [Three.js](https://github.com/mrdoob/three.js/tree/r187) | MIT renderer bundled for the on-demand 3D preview. Its license is included. |
| [occt-import-js 0.0.23](https://github.com/kovacsv/occt-import-js/tree/c2148e54b456b571238d35cac037d304053d64b2) and [Open CASCADE 7.6.1](https://github.com/Open-Cascade-SAS/OCCT/tree/d2abb6d844231cb8f29be6894440874a4700e4a5) | Separate, unmodified JavaScript and WASM files from the pinned npm package. Included notices cover LGPL 2.1 and the Open CASCADE exception. The release includes corresponding source archives with the upstream build scripts. |
| [FreeCAD](https://github.com/FreeCAD/FreeCAD) | Optional development tool for generating nominal STEP bodies. The application and Python runtime are excluded from the beta. |
