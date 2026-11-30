# Workbench library bridge

WorkbenchHost.pas implements three Altium Designer operations for the Workbench worker:

- CompileWorkbenchLibrary opens the staged LCSC.LibPkg, compiles it and closes that staging project. It returns to the previously active document if available.
- ApplyWorkbenchLibrary registers or refreshes a Workbench-owned LCSC.IntLib, checks the expected component revision and retires a prior Workbench registration when requested.
- PlaceWorkbenchPart verifies the selected symbol on an active SchDoc and starts Altium's interactive placement command.

The installer sets the workspace path in the script. The Python backend watches for saved source changes. The Node worker merges imports into LCSC.SchLib and LCSC.PcbLib, validates the staged build, and activates the new IntLib revision under the stable library path. It retains the previous revision for rollback. The worker and the Altium script exchange local request and status files. The npnp CLI is installed separately. Workbench includes standard footprints for supported chip resistors and MLCCs.
