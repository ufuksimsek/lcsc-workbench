import configparser
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from catalog import CODE, FAMILY_LABELS

ROOT = Path(os.environ.get("LCSC_WORKBENCH_BRIDGE_ROOT", Path(__file__).resolve().parent.parent / "integration"))
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
DEFAULT_FOOTPRINTS = Path(os.environ.get(
    "LCSC_STANDARD_FOOTPRINTS", ROOT.parent / "footprints"
))
DEFAULT_PUBLICATIONS = ROOT / "Library" / "PublishedIntLib"
SETTINGS_FILE = ROOT.parent / "library-settings.ini"
CHIP_SIZES = {
    "01005": "0402", "0201": "0603", "0402": "1005", "0603": "1608",
    "0805": "2012", "1206": "3216", "1210": "3225", "2512": "6432",
}
PASSIVES = {
    "Direnç": "Resistors", "Resistors": "Resistors",
    "Kondansatör": "Capacitors", "Capacitors": "Capacitors",
    "Bobin": "Inductors", "Inductors": "Inductors",
}
DEFAULT_RESISTOR_STYLE = "iec"
DEFAULT_PASSIVE_SPAN = "300"


def passive_category(part):
    family = str(part.get("family") or "")
    sub = str(part.get("subcategory") or "")
    desc = str(part.get("description") or "")
    if family in PASSIVES:
        return PASSIVES[family]
    if "ferrite bead" in sub.lower() or (family == "Filters" and "ferrite bead" in desc.lower()):
        return "FerriteBeads"
    return ""


def passive_display_value(part, category):
    val = str(part.get("display_value") or "").strip()
    if val:
        return val
    specs = part.get("specs") or {}
    if not isinstance(specs, dict):
        return ""
    lookup_keys = {
        "Resistors": ("Resistance",),
        "Capacitors": ("Capacitance",),
        "Inductors": ("Inductance",),
        "FerriteBeads": ("Impedance @ Frequency", "Impedance"),
    }.get(category, ())
    for key in lookup_keys:
        found = str(specs.get(key) or "").strip()
        if found and found != "-":
            return found
    return ""


def preferences():
    config = configparser.ConfigParser(interpolation=None)
    config.read(SETTINGS_FILE, encoding="utf-8-sig")
    return config["Library"] if config.has_section("Library") else {}


def settings():
    saved = preferences()
    publications = Path(saved.get("publications", DEFAULT_PUBLICATIONS))
    library = ROOT / "Library"
    queue = ROOT / "ipc" / "intlib-queue"
    current = publications / "Current"
    locked = any(os.path.lexists(path) for path in (
        queue / "active-intlib.json", library / "LCSC.LibPkg",
        library / "Project Outputs for LCSC" / "LCSC.IntLib", current,
    ))
    resistor_style = saved.get("resistor_style", DEFAULT_RESISTOR_STYLE).strip().lower()
    if resistor_style not in ("iec", "ieee", "lcsc"):
        resistor_style = DEFAULT_RESISTOR_STYLE
    passive_span = saved.get("passive_span", DEFAULT_PASSIVE_SPAN).strip()
    if passive_span not in ("300", "400"):
        passive_span = DEFAULT_PASSIVE_SPAN
    return {
        "publications": str(publications),
        "defaultPublications": str(DEFAULT_PUBLICATIONS),
        "libraryFile": str(current / "LCSC.IntLib"),
        "libraryLocationLocked": locked,
        "footprints": saved.get("footprints", str(DEFAULT_FOOTPRINTS)),
        "defaultFootprints": str(DEFAULT_FOOTPRINTS),
        "resistorStyle": resistor_style,
        "defaultResistorStyle": DEFAULT_RESISTOR_STYLE,
        "passiveSpan": passive_span,
        "defaultPassiveSpan": DEFAULT_PASSIVE_SPAN,
    }


def selected_directory(value, label):
    if not isinstance(value, str) or any(ord(char) < 32 for char in value):
        raise ValueError(f"Enter a valid {label} path.")
    folder = Path(value.strip())
    if not folder.is_absolute() or not folder.is_dir():
        raise ValueError(f"Choose an existing folder for {label}.")
    return folder.resolve(strict=True)


def validate_publication_folder(folder):
    if not re.fullmatch(r"[A-Za-z]:", folder.drive) or folder == Path(folder.anchor):
        raise ValueError("Choose an empty folder on a local NTFS drive for the library.")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    volume = ctypes.create_unicode_buffer(32768)
    filesystem = ctypes.create_unicode_buffer(32)
    if (not kernel.GetVolumePathNameW(str(folder), volume, len(volume))
            or kernel.GetDriveTypeW(volume) == 4  # DRIVE_REMOTE
            or not kernel.GetVolumeInformationW(volume, None, 0, None, None, None, filesystem, len(filesystem))
            or filesystem.value.lower() != "ntfs" or any(folder.iterdir())):
        raise ValueError("Choose an empty folder on a local NTFS drive for the library.")
    try:
        with tempfile.TemporaryFile(dir=folder):
            pass
    except OSError as error:
        raise ValueError("The library output folder must be writable.") from error


def save_settings(data):
    current = settings()
    queue = ROOT / "ipc" / "intlib-queue"
    if any((queue / name).exists() for name in ("worker.lock", "place.lock")) or any(queue.glob("*.ini")):
        raise RuntimeError("Wait for the current library operation to finish.")
    publications = data.get("publications", current["publications"])
    if publications != current["publications"]:
        if current["libraryLocationLocked"]:
            raise ValueError("The library location is fixed after the first import.")
        if publications != current["defaultPublications"]:
            folder = selected_directory(publications, "the library")
            validate_publication_folder(folder)
            publications = str(folder)
        elif os.path.lexists(DEFAULT_PUBLICATIONS / "Current"):
            raise ValueError("The default folder already contains a Workbench library.")
    footprints = data.get("footprints", current["footprints"])
    if footprints not in (current["footprints"], current["defaultFootprints"]):
        footprints = str(selected_directory(footprints, "standard footprints"))
    resistor_style = str(data.get("resistorStyle", current["resistorStyle"])).strip().lower()
    if resistor_style not in ("iec", "ieee", "lcsc"):
        raise ValueError("Choose IEC, IEEE, or LCSC original for passive schematic symbols.")
    passive_span = str(data.get("passiveSpan", current["passiveSpan"])).strip()
    if passive_span not in ("300", "400"):
        raise ValueError("Choose 300 mil or 400 mil for the passive symbol size.")
    saved = {}
    if publications != current["defaultPublications"]:
        saved["publications"] = publications
    if footprints != current["defaultFootprints"]:
        saved["footprints"] = footprints
    if resistor_style != DEFAULT_RESISTOR_STYLE:
        saved["resistor_style"] = resistor_style
    if passive_span != DEFAULT_PASSIVE_SPAN:
        saved["passive_span"] = passive_span
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    config = configparser.ConfigParser(interpolation=None)
    config["Library"] = saved
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8-sig", dir=SETTINGS_FILE.parent,
                                     prefix="library-settings-", suffix=".tmp", delete=False) as stream:
        pending = Path(stream.name)
        try:
            config.write(stream, space_around_delimiters=False)
            stream.close()
            pending.replace(SETTINGS_FILE)
        finally:
            pending.unlink(missing_ok=True)
    return settings()


def standard_footprint(part):
    subcategory, package = part["subcategory"], part["package"]
    size = CHIP_SIZES.get(package)
    if size and subcategory == "Chip Resistor - Surface Mount":
        folder, label, model = "Resistor - Chip", "RESISTOR - CHIP", f"RES {package}_{size}"
    elif size and subcategory == "Multilayer Ceramic Capacitors MLCC - SMD/SMT":
        folder, label, model = "Capacitor - MLCC", "CAPACITOR - MLCC", f"CAP {package}_{size}"
    else:
        return None
    footprints = Path(preferences().get("footprints", DEFAULT_FOOTPRINTS))
    library = footprints / folder / f"PCB - {label} - {model}.PCBLIB"
    if not library.is_file():
        raise ValueError(f"Could not find the standard PCB library for {model}.")
    return library, model


def integration():
    worker = ROOT / "Library" / "StandardPassives" / "update-intlib.cjs"
    normalizer = worker.parent / "normalize-export.cjs"
    host = ROOT / "altium-bridge"
    settings_file = ROOT / "ipc" / "appsettings.json"
    queue = ROOT / "ipc" / "intlib-queue"
    required = (worker, normalizer, settings_file, host / "WorkbenchHost.PrjScr", host / "WorkbenchHost.pas")
    if not queue.is_dir() or not all(file.is_file() for file in required):
        raise RuntimeError("Workbench library integration is not configured.")
    settings = json.loads(settings_file.read_text(encoding="utf-8-sig"))
    configured_node = settings.get("NodeExecutablePath")
    node = configured_node if configured_node and Path(configured_node).is_file() else shutil.which("node")
    if not node:
        raise RuntimeError("Could not find Node.js for Workbench library integration.")
    converter = Path(settings["NpnpExecutablePath"])
    root = Path(settings["LibraryRootDirectory"])
    if not converter.is_file() or not all((root / directory).is_dir() for directory in ("SchLib", "PcbLib")):
        raise RuntimeError("Could not find the Altium converter or the source library folders.")
    return Path(node), worker, queue, converter, root


def clean_designator(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,14}\??", raw):
        raise ValueError("Designator must start with a letter and use only letters, digits, or '_' (e.g. U?, IC?, J?).")
    return raw if raw.endswith("?") else raw + "?"


def _find_occt_js():
    candidates = [
        DEFAULT_FOOTPRINTS.parent / "ui" / "preview3d" / "occt-import-js.js",
        ROOT.parent / "panel" / "preview3d" / "node_modules" / "occt-import-js" / "dist" / "occt-import-js.js",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return ""


def normalize_source(node, worker, code, schematic, footprint=None, designator=""):
    normalizer = worker.parent / "normalize-export.cjs"
    args = [str(node), str(normalizer), code, str(schematic), *([str(footprint)] if footprint else [])]
    env = {
        **os.environ,
        "LCSC_CUSTOM_DESIGNATOR": designator or "",
        "LCSC_OCCT_PATH": os.environ.get("LCSC_OCCT_PATH") or _find_occt_js(),
    }
    check = subprocess.run(
        args, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=30, creationflags=NO_WINDOW, env=env,
    )
    if check.returncode:
        detail = check.stderr.strip().splitlines()
        message = next((line.split("Error: ", 1)[1] for line in detail if "Error: " in line), "")
        raise RuntimeError(message or "The converter returned a different LCSC part.")
    return check.stdout.strip()


def worker_command(*args):
    node, worker, *_ = integration()
    env = {**os.environ, "LCSC_WORKBENCH_PYTHON": sys.executable}
    try:
        result = subprocess.run(
            [str(node), str(worker), *args], capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=145 if args[0] in {"--place", "--remove", "--sync-saved-library"} else 16,
            creationflags=NO_WINDOW, env=env,
        )
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("The Workbench library bridge did not respond in time.") from error
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Could not read LCSC.IntLib.")
    return result.stdout


def installed():
    return json.loads(worker_command("--list-active"))["entries"]


def pending_library_build():
    if not (ROOT / "ipc" / "intlib-queue" / "active-intlib.json").is_file():
        return None
    library = ROOT / "Library"
    candidates = (library / "LCSC.LibPkg", library / "LCSC.SchLib", library / "LCSC.PcbLib",
                  library / "Project Outputs for LCSC" / "LCSC.IntLib")
    try:
        published = Path(preferences().get("publications", DEFAULT_PUBLICATIONS)) / "Current" / "LCSC.IntLib"
        published_at = published.stat().st_mtime_ns
        changes = []
        for file in candidates:
            try:
                state = file.stat()
            except FileNotFoundError:
                continue
            if state.st_size and state.st_mtime_ns > published_at:
                changes.append((file, state.st_mtime_ns, state.st_size))
        if changes:
            return tuple(changes)
    except (OSError, configparser.Error):
        # Altium or the Workbench worker may be switching the output file.
        return None
    return None


def apply_saved_library():
    return json.loads(worker_command("--sync-saved-library"))["published"]


def preview_model(code):
    return json.loads(worker_command("--preview-model", code))


def place_part(code):
    worker_command("--place", code)
    return f"{code} is ready to place. Click the schematic to place it or press Esc to exit."


def remove_part(code):
    worker_command("--remove", code)
    return f"{code} was removed from LCSC.IntLib."


def copy_new(source, target):
    try:
        with target.open("xb") as destination:
            try:
                with source.open("rb") as stream:
                    shutil.copyfileobj(stream, destination)
            except Exception:
                destination.close()
                target.unlink(missing_ok=True)
                raise
    except FileExistsError:
        if target.stat().st_size == 0:
            raise RuntimeError(f"The source file is empty ({target.name}).") from None


def export_sources(part, temp_dir, converter, node, worker, schematic_only=False, designator=""):
    code = part["code"].upper()
    result = subprocess.run(
        [str(converter), "altium", code, "-o", str(temp_dir), "--language", "en",
         *(["--schlib"] if schematic_only else [])],
        capture_output=True, timeout=75, creationflags=NO_WINDOW,
    )
    schematic = list(temp_dir.glob("*.SchLib"))
    footprint = list(temp_dir.glob("*.PcbLib"))
    if result.returncode or len(schematic) != 1 or len(footprint) != (0 if schematic_only else 1):
        error = result.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(error[-450:] if error else "Could not load the EasyEDA symbol or footprint.")
    pcb = footprint[0] if footprint else None
    reference = normalize_source(node, worker, code, schematic[0], pcb, designator=designator)
    return schematic[0], pcb, reference


def replace_file(source, target):
    temp = target.with_suffix(target.suffix + f".tmp-{os.getpid()}")
    try:
        shutil.copyfile(source, temp)
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)


def add_part(part, notify=lambda _message: None, dry_run=False, reimport=False, place_after=False, designator=""):
    if not CODE.fullmatch(part["code"]):
        raise ValueError("Invalid LCSC code.")
    custom_designator = clean_designator(designator)
    node, worker, queue, converter, root = integration()
    code = part["code"].upper()
    if not dry_run and not reimport and code in installed():
        if place_after:
            return {"message": place_part(code)}
        return f"{code} is already in LCSC.IntLib."
    category = passive_category(part)
    current_settings = settings()
    display_value = passive_display_value(part, category) if category else ""
    prefix = re.sub(r"[^A-Za-z0-9_.+-]", "_", part["mpn"]).strip(".")[:85] or code
    basename = f"{code}_{prefix}"
    schematic = root / "SchLib" / f"{basename}.SchLib"
    standard = standard_footprint(part) if category else None
    footprint, model = standard if standard is not None else (root / "PcbLib" / f"{basename}.PcbLib", "")

    if dry_run or reimport or not (schematic.is_file() and footprint.is_file()):
        notify(f"Downloading {code} {'symbol' if model else 'symbol and footprint'}…")
        with tempfile.TemporaryDirectory(prefix="lcsc-workbench-") as temp:
            src_sch, src_pcb, reference = export_sources(
                part, Path(temp), converter, node, worker,
                schematic_only=bool(model), designator=custom_designator,
            )
            if dry_run:
                return f"Test import completed for {code} ({reference})."
            if reimport:
                replace_file(src_sch, schematic)
                if src_pcb is not None:
                    replace_file(src_pcb, footprint)
            else:
                # Do not mix cached artwork from another export with a newly converted file.
                if not model and schematic.exists() != footprint.exists():
                    raise RuntimeError("A component source file is missing. The existing file was preserved.")
                copy_new(src_sch, schematic)
                if src_pcb is not None:
                    copy_new(src_pcb, footprint)
    else:
        reference = normalize_source(node, worker, code, schematic, designator=custom_designator)
    if not reference.upper().endswith(f"__{code}"):
        raise RuntimeError("The source symbol has a different LCSC code.")

    description = " ".join(f"{part['subcategory']} {part['description']}".split())
    request = queue / f"{uuid.uuid4()}.ini"
    pending = request.with_suffix(".pending")
    pending.write_text(
        f"[Job]\nCode={code}\nSymbol={reference}\nCategory={category}\n"
        f"Description={description}\nPartCount=1\nSchLib={schematic}\nPcbLib={footprint}\n"
        f"StandardModel={model}\nReimport={1 if reimport else 0}\nPlaceAfterAdd={1 if place_after else 0}\n"
        f"ResistorStyle={current_settings['resistorStyle']}\nPassiveSpan={current_settings['passiveSpan']}\n"
        f"DisplayValue={display_value}\nDesignator={custom_designator}\n",
        encoding="utf-8",
    )
    pending.rename(request)
    notify(f"Waiting for Altium to {'re-import' if reimport else 'compile'} {code}…")
    worker_env = {**os.environ, "LCSC_WORKBENCH_PYTHON": sys.executable}
    process = subprocess.Popen(
        [str(node), str(worker)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=NO_WINDOW, env=worker_env,
    )
    done, failed = (Path(f"{request}.{suffix}") for suffix in ("done", "failed"))
    deadline = time.monotonic() + 140
    while time.monotonic() < deadline:
        if done.is_file():
            added_msg = f"{code} {'was re-imported into' if reimport else 'is ready in'} LCSC.IntLib."
            if not place_after:
                return added_msg
            done_text = done.read_text(encoding="utf-8", errors="replace")
            placement = next(
                (line.split("PlacementStatus=", 1)[1].strip() for line in done_text.splitlines()
                 if line.startswith("PlacementStatus=")),
                "",
            )
            if placement == "PLACED":
                return {"message": f"{code} is ready to place. Click the schematic to place it or press Esc to exit."}
            if placement.startswith("PLACE_ERR:"):
                return {"message": added_msg, "placementError": placement.split("PLACE_ERR:", 1)[1].strip()}
            try:
                return {"message": place_part(code)}
            except (RuntimeError, OSError) as error:
                return {"message": added_msg, "placementError": str(error)}
        if failed.is_file():
            lines = (queue / "updates.log").read_text(encoding="utf-8", errors="replace").splitlines()
            detail = next((line.split(f"{request.name}: ", 1)[1] for line in reversed(lines)
                           if f"{request.name}: " in line), "")
            raise RuntimeError(detail or "Could not update the Altium library.")
        if process.poll() not in (None, 0) and not (queue / "worker.lock").exists():
            raise RuntimeError("Could not start compiling LCSC.IntLib.")
        time.sleep(0.05)
    raise TimeoutError("Compilation timed out. The request may still be queued.")
