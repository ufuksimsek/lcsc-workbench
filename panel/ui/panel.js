"use strict";

const $ = id => document.getElementById(id);
const bridge = window.chrome?.webview;
const pending = new Map();
const format = new Intl.NumberFormat("en-US");
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 7 });
const labels = { package: "Package", part_class: "JLCPCB class", maker: "Manufacturer",
    "Voltage Rating": "Voltage rating", "Power(Watts)": "Power (W)" };
const familyGroups = new Map();
const wide = matchMedia("(min-width: 640px)");
const workspace = $("workspace");
const result = $("parts");
const partMenu = $("part-menu");
const detail = $("detail");
const splitter = $("detail-splitter");
const widthKey = "workbench.detailWidth";
const themeKey = "workbench.theme";
const inStockKey = "workbench.inStockOnly.v1";
const favoritesKey = "workbench.favorites.v1";
const categoryFiltersKey = "workbench.categoryFilters.v1";
const favorites = new Set();

function saveFavorites() {
    try { localStorage.setItem(favoritesKey, JSON.stringify([...favorites])); } catch {}
}
try {
    const savedFavs = JSON.parse(localStorage.getItem(favoritesKey) || "[]");
    if (Array.isArray(savedFavs)) {
        for (const code of savedFavs) if (typeof code === "string") favorites.add(code.toUpperCase());
    }
} catch {}

function toggleFavorite(code) {
    const upper = code.toUpperCase();
    if (favorites.has(upper)) favorites.delete(upper);
    else favorites.add(upper);
    saveFavorites();
    const row = result.querySelector(`[data-code="${upper}"] .mpn`);
    if (row) {
        const part = rows.find(item => item.code === upper);
        const label = part?.mpn || upper;
        row.textContent = favorites.has(upper) ? `★ ${label}` : label;
    }
    if (onlyFavorites) search(page);
    return favorites.has(upper);
}

function applyTheme(theme) {
    const mode = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = mode;
    const select = $("theme-select");
    if (select) select.value = mode;
    try { localStorage.setItem(themeKey, mode); } catch {}
}
try {
    applyTheme(localStorage.getItem(themeKey) || "dark");
} catch {
    applyTheme("dark");
}
try {
    const savedInStock = localStorage.getItem(inStockKey);
    $("in-stock-only").checked = savedInStock !== "false";
} catch {
    $("in-stock-only").checked = true;
}
const categoryStates = new Map();
const dialog = $("filter");
const cadPanel = $("cad-preview");
const cadSplitter = $("cad-splitter");
const cadHeightKey = "workbench.cadHeight";
const cadZoom = $("cad-zoom");
let requestId = 0;
let searchId = 0;
let facetId = 0;
let recommendationsId = 0;
let recommendations = [];
let quickFacet = null;
let searchTimer;
let facetTimer;
let page = 0;
let total = 0;
let facetPage = 0;
let library = {};
let libraryAvailable = false;
let onlyInstalled = false;
let onlyFavorites = false;
let active = null;
let criteria = emptyFilters();
let lastFamily = "";
let edit = {};
let working = false;
let rows = [];
let menuRow = null;
let temporaryCategoryView = false;

try {
    const saved = JSON.parse(localStorage.getItem(categoryFiltersKey));
    if (saved) {
        for (const [family, state] of saved.categories) categoryStates.set(family, state);
        lastFamily = saved.family;
    }
} catch {
    // Filters remain available for the current session when browser storage is unavailable.
}

function emptyFilters() {
    return { selected: {} };
}

function saveCategoryFilters() {
    if (onlyInstalled || onlyFavorites) return;
    temporaryCategoryView = false;
    const family = $("family").value;
    const subgroup = $("subgroup").value;
    const scopes = categoryStates.get(family)?.scopes;
    categoryStates.set(family, {
        subgroup,
        query: $("query").value,
        basicOnly: $("basic-only").checked,
        scopes: { ...scopes, [subgroup]: structuredClone(criteria) }
    });
    lastFamily = family;
    try {
        localStorage.setItem(categoryFiltersKey, JSON.stringify({
            family,
            categories: [...categoryStates]
        }));
    } catch {
        // The in-memory category states are still available.
    }
}

function restoreCategoryFilters() {
    const saved = categoryStates.get($("family").value);
    subgroups(saved?.subgroup);
    if (!onlyInstalled) $("query").value = saved?.query || "";
    $("basic-only").checked = Boolean(saved?.basicOnly);
    restoreScopeFilters();
}

function restoreScopeFilters() {
    const scopes = categoryStates.get($("family").value)?.scopes;
    const subgroup = $("subgroup").value;
    criteria = scopes && Object.hasOwn(scopes, subgroup) ? structuredClone(scopes[subgroup]) : emptyFilters();
}

function make(tag, content = "", classes = "") {
    const node = document.createElement(tag);
    node.textContent = content;
    if (classes) node.className = classes;
    return node;
}

function rpc(action, data = {}, progress) {
    return new Promise((resolve, reject) => {
        if (!bridge) {
            reject(new Error("Open this panel from Altium."));
            return;
        }
        const id = ++requestId;
        pending.set(id, { resolve, reject, progress });
        bridge.postMessage({ id, action, data });
    });
}

bridge?.addEventListener("message", ({ data }) => {
    if (data.librarySync) {
        setStatus(data.librarySync, data.error === true);
        return;
    }
    if (data.fatal) {
        for (const request of pending.values()) request.reject(new Error(data.fatal));
        pending.clear();
        return;
    }
    const request = pending.get(data.id);
    if (!request) return;
    if ("progress" in data) {
        request.progress?.(data.progress, data.percent);
        return;
    }
    pending.delete(data.id);
    if ("error" in data) request.reject(new Error(data.error));
    else request.resolve(data.result);
});

function setStatus(text, isError = false) {
    $("status").textContent = text;
    $("status").title = text;
    $("status").classList.toggle("error", isError);
}

function option(value, title = value) {
    const opt = make("option", title);
    opt.value = value;
    return opt;
}

async function boot() {
    const summary = await rpc("summary");
    library = summary.installed;
    libraryAvailable = !summary.libraryError;
    $("installed").disabled = !libraryAvailable;
    $("installed").title = summary.libraryError || "";
    const snapshotEl = $("snapshot");
    snapshotEl.textContent = "Live JLCPCB";
    snapshotEl.title = "Real-time JLCPCB SMT component catalog";
    $("refresh").title = "Refresh live JLCPCB results";
    familyGroups.clear();
    for (const [family, subgroup, count] of summary.groups) {
        if (!familyGroups.has(family)) familyGroups.set(family, []);
        if (subgroup) familyGroups.get(family).push([subgroup, count]);
    }
    $("family").replaceChildren(option("", "All categories"));
    const families = [...familyGroups.keys()].map(key => [key, summary.familyLabels?.[key] || key]);
    for (const [key, label] of families.sort((a, b) => a[1].localeCompare(b[1], "en"))) {
        $("family").append(option(key, label));
    }
    $("family").value = familyGroups.has(lastFamily) ? lastFamily : "";
    restoreCategoryFilters();
    renderChips();
    if (summary.libraryError) setStatus(summary.libraryError);
    await search();
}

function subgroups(previous = "") {
    const available = familyGroups.get($("family").value) || [];
    const dropdown = $("subgroup");
    dropdown.replaceChildren(option("", "All subcategories"));
    for (const [label, count] of available.sort((a,b) => a[0].localeCompare(b[0], "en"))) {
        const title = typeof count === "number" ? `${label} (${format.format(count)})` : label;
        dropdown.append(option(label, title));
    }
    dropdown.value = available.some(([value]) => value === previous) ? previous : "";
    dropdown.hidden = available.length === 0;
}

function filters(forFacet = false) {
    const [sort, dir] = $("sort").value.split(":");
    const hideCatalogFilters = onlyInstalled || onlyFavorites;
    return {
        query: $("query").value.trim(), onlyInstalled, onlyFavorites,
        favoriteCodes: onlyFavorites ? [...favorites] : undefined,
        family: hideCatalogFilters ? "" : $("family").value,
        subgroup: hideCatalogFilters ? "" : $("subgroup").value,
        selected: hideCatalogFilters ? {} : forFacet ? edit : (criteria.selected || {}),
        basicOnly: !hideCatalogFilters && $("basic-only").checked,
        inStockOnly: $("in-stock-only").checked,
        sort: sort || "stock", descending: dir !== "asc"
    };
}

function scheduleSearch() {
    saveCategoryFilters();
    clearTimeout(searchTimer);
    ++searchId;
    searchTimer = setTimeout(() => search(), 260);
}

function updateLiveSubgroupCount(family, subgroup, count) {
    if (!family || !subgroup || typeof count !== "number") return;
    const list = familyGroups.get(family);
    if (list) {
        const entry = list.find(([name]) => name === subgroup);
        if (entry) entry[1] = count;
    }
    const dropdown = $("subgroup");
    for (const opt of dropdown.options) {
        if (opt.value === subgroup) {
            opt.textContent = `${subgroup} (${format.format(count)})`;
            break;
        }
    }
}

async function search(target = 0, focusCode = "") {
    closePartMenu();
    clearTimeout(searchTimer);
    const id = ++searchId;
    $("busy").textContent = focusCode ? `Locating ${focusCode}…` : "Searching…";
    $("previous").disabled = $("next").disabled = true;
    try {
        const request = { ...filters(), page: target, focusCode };
        let found = await rpc("search", request);
        if (id !== searchId || found?.cancelled) return;
        const filtered = request.query || request.basicOnly || Object.keys(request.selected).length;
        if (focusCode && filtered && !found.rows.some(part => part.code === focusCode)) {
            const unfiltered = await rpc("search", {
                ...request, query: "", basicOnly: false, selected: {}
            });
            if (id !== searchId) return;
            if (unfiltered.rows.some(part => part.code === focusCode)) {
                found = unfiltered;
                $("query").value = "";
                $("basic-only").checked = false;
                criteria = emptyFilters();
                temporaryCategoryView = true;
                renderChips();
                setStatus("Showing the part with category filters temporarily cleared.");
            }
        }
        if (id !== searchId) return;
        page = found.page;
        total = found.total;
        rows = found.rows;
        active = null;
        positionDetail();
        closeCad();
        renderRows();
        if (!filtered && !onlyInstalled && !onlyFavorites) {
            if (request.family && request.subgroup) {
                updateLiveSubgroupCount(request.family, request.subgroup, found.total);
            } else if (!request.family) {
                const suffix = request.inStockOnly ? "in stock" : "parts";
                $("snapshot").textContent = `Live JLCPCB · ${format.format(found.total)} ${suffix}`;
            }
        }
        if (focusCode) {
            const index = rows.findIndex(part => part.code === focusCode);
            if (index >= 0) {
                const row = result.children[index];
                selectPart(rows[index], row);
                row.focus({ preventScroll: true });
                row.scrollIntoView({ block: "nearest" });
            } else {
                setStatus(`${focusCode} is no longer available in this category.`, true);
            }
        } else if (!onlyInstalled) {
            setStatus("Live JLCPCB stock");
        } else {
            setStatus("LCSC.IntLib · Live JLCPCB stock");
        }
    } catch (error) {
        if (id !== searchId) return;
        rows = [];
        total = page = 0;
        active = null;
        positionDetail();
        closeCad();
        renderRows();
        setStatus(error.message, true);
    } finally {
        if (id === searchId) $("busy").textContent = "";
    }
}

function renderRows() {
    closePartMenu();
    result.replaceChildren();
    for (const part of rows) {
        const row = make("button", "", "part");
        row.type = "button";
        row.setAttribute("aria-expanded", "false");
        row.dataset.code = part.code;
        const baseTitle = part.mpn || part.code;
        const title = make("span", favorites.has(part.code) ? `★ ${baseTitle}` : baseTitle, "mpn");
        title.title = baseTitle;
        const stockText = part.stock === null ? "—" : part.stock === 0 ? "Out of stock" : format.format(part.stock);
        const stockClass = part.stock === 0 ? "stock out-of-stock" : "stock";
        const unitPrice = typeof part.unit_price === "number" && part.unit_price > 0 ? money.format(part.unit_price) : "";
        row.append(title, make("span", stockText, stockClass),
            make("span", [part.code, part.display_value, part.package, unitPrice, part.part_class].filter(Boolean).join(" · "), "meta"),
            make("span", part.code in library ? "In library" : "", "library-mark"));
        row.addEventListener("click", () => selectPart(part, row));
        row.addEventListener("keydown", event => {
            if (event.key === "ArrowDown" && row.nextElementSibling?.classList.contains("part")) {
                event.preventDefault();
                row.nextElementSibling.focus();
            } else if (event.key === "ArrowUp" && row.previousElementSibling?.classList.contains("part")) {
                event.preventDefault();
                row.previousElementSibling.focus();
            }
        });
        if (!onlyInstalled) {
            row.setAttribute("aria-haspopup", "menu");
            row.addEventListener("contextmenu", event => {
                event.preventDefault();
                const bounds = row.getBoundingClientRect();
                openPartMenu(part, row, event.clientX || bounds.left, event.clientY || bounds.bottom);
            });
            row.addEventListener("keydown", event => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                event.preventDefault();
                const bounds = row.getBoundingClientRect();
                openPartMenu(part, row, bounds.left, bounds.bottom);
            });
        }
        result.append(row);
    }
    if (!rows.length) result.append(make("div", "No matching parts.", "note"));
    $("count").textContent = `${format.format(total)} parts`;
    $("page").textContent = `${format.format(page + 1)} / ${format.format(Math.max(1, Math.ceil(total / 80)))}`;
    $("previous").disabled = page === 0;
    $("next").disabled = (page + 1) * 80 >= total;
    result.scrollTop = 0;
}

function closePartMenu(restoreFocus = false) {
    if (restoreFocus) menuRow?.focus({ preventScroll: true });
    partMenu.hidden = true;
    menuRow = null;
}

function openPartMenu(part, row, x, y) {
    menuRow = row;
    const actions = [["Show in Category", () => {
        if (!temporaryCategoryView) saveCategoryFilters();
        if (part.family && !familyGroups.has(part.family)) {
            familyGroups.set(part.family, []);
            $("family").append(option(part.family, part.family));
        }
        if (part.family && part.subcategory) {
            const list = familyGroups.get(part.family);
            if (list && !list.some(([name]) => name === part.subcategory)) {
                list.push([part.subcategory, 1]);
            }
        }
        $("family").value = part.family;
        restoreCategoryFilters();
        subgroups(part.subcategory);
        restoreScopeFilters();
        changeCategory(part.code);
    }, !part.family]];
    actions.push([favorites.has(part.code) ? "Remove from Favorites" : "Add to Favorites", () => toggleFavorite(part.code), false]);
    for (const [label, operation] of partOperations(part)) {
        actions.push([label, () => changePart(part, operation), working || !libraryAvailable]);
    }
    partMenu.replaceChildren(...actions.map(([label, run, disabled]) => {
        const button = make("button", label);
        button.type = "button";
        button.tabIndex = -1;
        button.setAttribute("role", "menuitem");
        button.disabled = disabled;
        button.onclick = () => { closePartMenu(true); run(); };
        return button;
    }));
    partMenu.hidden = false;
    partMenu.style.left = Math.max(4, Math.min(x, innerWidth - partMenu.offsetWidth - 4)) + "px";
    partMenu.style.top = Math.max(4, Math.min(y, innerHeight - partMenu.offsetHeight - 4)) + "px";
    partMenu.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
}

partMenu.addEventListener("keydown", event => {
    if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        closePartMenu(true);
        return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...partMenu.querySelectorAll("button:not(:disabled)")];
    const index = items.indexOf(document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
        (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus({ preventScroll: true });
});
document.addEventListener("pointerdown", event => {
    if (!partMenu.contains(event.target)) closePartMenu();
});
result.addEventListener("scroll", () => closePartMenu());
window.addEventListener("resize", () => closePartMenu());

function positionDetail() {
    detail.hidden = !active;
    splitter.hidden = !active || !wide.matches;
    if (!active) return;
    if (wide.matches) workspace.append(detail);
    else active.row.after(detail);
}

function updateSplitter() {
    if (splitter.hidden) return;
    const width = Math.round(detail.getBoundingClientRect().width);
    splitter.setAttribute("aria-valuemin", "220");
    splitter.setAttribute("aria-valuemax", String(workspace.clientWidth - 192));
    splitter.setAttribute("aria-valuenow", String(width));
    splitter.setAttribute("aria-valuetext", `${width} pixels`);
}

function setDetailWidth(width, remember = false) {
    if (width === null) workspace.style.removeProperty("--detail-width");
    else {
        width = Math.max(220, Math.min(workspace.clientWidth - 192, Math.round(width)));
        workspace.style.setProperty("--detail-width", `${width}px`);
    }
    if (remember) {
        try {
            if (width === null) localStorage.removeItem(widthKey);
            else localStorage.setItem(widthKey, String(width));
        } catch {
            // Resizing still works when browser storage is unavailable.
        }
    }
}

try {
    const savedWidth = Number(localStorage.getItem(widthKey));
    if (savedWidth > 0 && Number.isFinite(savedWidth)) workspace.style.setProperty("--detail-width", `${savedWidth}px`);
} catch {
    // Use the default when browser storage is unavailable.
}

let drag = null;
splitter.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    drag = { x: event.clientX, width: detail.getBoundingClientRect().width, moved: false };
    splitter.setPointerCapture(event.pointerId);
    splitter.focus({ preventScroll: true });
    splitter.classList.add("dragging");
    event.preventDefault();
});
splitter.addEventListener("pointermove", event => {
    if (!drag || !splitter.hasPointerCapture(event.pointerId) || event.clientX === drag.x && !drag.moved) return;
    drag.moved = true;
    setDetailWidth(drag.width + drag.x - event.clientX);
});
splitter.addEventListener("lostpointercapture", () => {
    if (drag?.moved && !splitter.hidden) setDetailWidth(detail.getBoundingClientRect().width, true);
    drag = null;
    splitter.classList.remove("dragging");
});
splitter.addEventListener("dblclick", () => setDetailWidth(null, true));
splitter.addEventListener("keydown", event => {
    const width = detail.getBoundingClientRect().width;
    const widths = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: 220, End: workspace.clientWidth - 192 };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    setDetailWidth(widths[event.key], true);
});
const detailResize = new ResizeObserver(updateSplitter);
detailResize.observe(detail);
detailResize.observe(workspace);

function productSpecifications(attributes) {
    const section = make("section", "", "specifications");
    const heading = make("h3", "Product Specifications");
    heading.id = "specifications-title";
    section.setAttribute("aria-labelledby", heading.id);
    section.append(heading);
    const entries = Object.entries(attributes || {}).filter(([, value]) =>
        value != null && (typeof value !== "string" || value.trim()));
    if (!entries.length) {
        section.append(make("p", "No specifications are available for this part.", "note"));
        return section;
    }
    const table = make("table");
    const body = make("tbody");
    for (const [key, value] of entries.sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true }))) {
        const row = make("tr");
        const name = make("th", key);
        name.scope = "row";
        row.append(name, make("td", typeof value === "object" ? JSON.stringify(value) : String(value)));
        body.append(row);
    }
    table.append(body);
    section.append(table);
    return section;
}

function selectPart(part, row) {
    const same = active?.part.code === part.code;
    active?.row.setAttribute("aria-expanded", "false");
    if (same) {
        active = null;
        positionDetail();
        closeCad();
        workspace.append(detail);
        return;
    }
    const selected = { part, row };
    active = selected;
    const existing = library[part.code];
    closeCad();
    showCad(selected);
    row.setAttribute("aria-expanded", "true");
    positionDetail();
    const heading = make("div", "", "detail-head");
    const title = make("div");
    const codeRow = make("div", "", "code-row");
    const copyCode = make("button", "Copy", "copy-code");
    copyCode.type = "button";
    copyCode.title = `Copy ${part.code}`;
    copyCode.onclick = () => {
        navigator.clipboard?.writeText(part.code).then(() => {
            copyCode.textContent = "Copied";
            setTimeout(() => { copyCode.textContent = "Copy"; }, 1200);
        }).catch(() => {});
    };
    const favButton = make("button", favorites.has(part.code) ? "★" : "☆", favorites.has(part.code) ? "fav-toggle active" : "fav-toggle");
    favButton.type = "button";
    favButton.title = favorites.has(part.code) ? "Remove from Favorites" : "Add to Favorites";
    favButton.onclick = () => {
        const isFav = toggleFavorite(part.code);
        favButton.textContent = isFav ? "★" : "☆";
        favButton.classList.toggle("active", isFav);
        favButton.title = isFav ? "Remove from Favorites" : "Add to Favorites";
    };
    codeRow.append(make("h2", part.code), copyCode, favButton);
    title.append(codeRow, make("p", part.maker || part.mpn || "", "note"));
    const actions = make("div", "", "part-actions");
    renderPartActions(actions, part);
    heading.append(title, actions);
    const overview = make("dl", "", "info-grid");
    const renderOverview = () => {
        overview.replaceChildren();
        const currentExisting = library[part.code];
        const items = [["MPN", part.mpn], ["Package", part.package], ["JLCPCB class", part.part_class],
            ["Category", part.subcategory], ["PCB model", currentExisting?.models?.join(", ")], ["Description", part.description]];
        for (const [label, value] of items) if (value) overview.append(make("dt", label), make("dd", value));
    };
    selected.refreshOverview = renderOverview;
    renderOverview();
    const live = make("div", "Checking live JLCPCB stock…", "live");
    const link = make("a", "LCSC product page", "note");
    link.href = `https://www.lcsc.com/product-detail/${part.code}.html`;
    link.target = "_blank";
    link.rel = "noopener";
    const gallery = make("div");
    detail.replaceChildren(heading, overview, productSpecifications(part.specs), gallery, live, link);
    detail.scrollTop = 0;
    rpc("live", { code: part.code }).then(data => {
        if (active !== selected) return;
        const rows = data.tiers.slice(0, 6).map(([min, price]) => `${format.format(min)}+ · ${money.format(price)}`);
        live.textContent = [`Live JLCPCB stock · ${format.format(data.stock)}`, ...rows].join("\n");
    }).catch(() => {
        if (active === selected) live.textContent = "Could not get live stock and pricing.";
    });
    const media = { code: part.code, image: part.image || "", kind: "metadata" };
    rpc("photos", media).then(data => {
        if (active !== selected) return;
        showPhotos(gallery, part, Array.isArray(data) ? data : data.urls);
        if (data.datasheet && !cadPanel.hidden) {
            const datasheet = $("datasheet");
            datasheet.hidden = false;
            datasheet.onclick = async () => {
                datasheet.disabled = true;
                try {
                    await rpc("photos", { ...media, kind: "openDatasheet" });
                } catch (error) {
                    if (active === selected) setStatus(error.message, true);
                } finally {
                    if (active === selected) datasheet.disabled = false;
                }
            };
        }
    }).catch(() => {});
}

let cadSymbols = [];
let cadSymbolIndex = 0;

function symbolPartLabel(index) {
    return String.fromCharCode(65 + (index % 26)) + (index >= 26 ? String(Math.floor(index / 26)) : "");
}

function renderCadSymbol(code) {
    const nav = $("cad-symbol-nav");
    const caption = $("cad-symbol-caption");
    if (cadSymbols.length > 1) {
        const partLetter = symbolPartLabel(cadSymbolIndex);
        caption.textContent = `Symbol · ${cadSymbols.length} parts`;
        $("cad-symbol-part").textContent = `${partLetter} (${cadSymbolIndex + 1}/${cadSymbols.length})`;
        $("cad-symbol-prev").disabled = cadSymbolIndex === 0;
        $("cad-symbol-next").disabled = cadSymbolIndex >= cadSymbols.length - 1;
        nav.hidden = false;
        setDrawing("cad-symbol", cadSymbols[cadSymbolIndex], `${code} · Symbol Part ${partLetter}`);
    } else {
        caption.textContent = "Symbol";
        nav.hidden = true;
        setDrawing("cad-symbol", cadSymbols[0] || null, `${code} · Symbol`);
    }
}

$("cad-symbol-prev").onclick = () => {
    if (cadSymbolIndex > 0 && active) {
        cadSymbolIndex--;
        renderCadSymbol(active.part.code);
    }
};
$("cad-symbol-next").onclick = () => {
    if (cadSymbolIndex + 1 < cadSymbols.length && active) {
        cadSymbolIndex++;
        renderCadSymbol(active.part.code);
    }
};

function closeCad() {
    stopCadModel();
    setCadMode(false);
    cadSymbols = [];
    cadSymbolIndex = 0;
    $("cad-symbol-caption").textContent = "Symbol";
    $("cad-symbol-nav").hidden = true;
    if (cadZoom.open) cadZoom.close();
    cadPanel.hidden = true;
    cadSplitter.hidden = true;
    $("datasheet").hidden = true;
    $("datasheet").disabled = false;
    $("datasheet").onclick = null;
    for (const id of ["cad-symbol", "cad-footprint"]) setDrawing(id, null, "");
}

function setDrawing(id, source, label, placeholder = "Drawing unavailable") {
    const button = $(id);
    if (!source?.startsWith?.("data:image/svg+xml;base64,")) {
        button.textContent = placeholder;
        button.disabled = true;
        button.onclick = null;
        return;
    }
    const image = make("img");
    image.alt = label;
    image.src = source;
    button.replaceChildren(image);
    button.disabled = false;
    image.onerror = () => {
        if (button.contains(image)) setDrawing(id, null, label);
    };
    button.onclick = () => {
        $("cad-zoom-title").textContent = label;
        const preview = $("cad-zoom-image");
        preview.classList.toggle("board-image", id === "cad-footprint");
        preview.replaceChildren(image.cloneNode());
        cadZoom.showModal();
    };
}

function showCad(selected) {
    const { code } = selected.part;
    setCadMode(false);
    cadPanel.hidden = false;
    cadSplitter.hidden = false;
    updateCadSplitter();
    setDrawing("cad-symbol", null, "", "Loading…");
    setDrawing("cad-footprint", null, "", "Loading…");
    rpc("photos", { code, kind: "cad" }).then(data => {
        if (active !== selected || cadPanel.hidden) return;
        cadSymbols = Array.isArray(data.symbols) && data.symbols.length ? data.symbols : (data.symbol ? [data.symbol] : []);
        cadSymbolIndex = 0;
        renderCadSymbol(code);
        setDrawing("cad-footprint", data.footprint, `${code} · Footprint`);
    }).catch(() => {
        if (active !== selected || cadPanel.hidden) return;
        setDrawing("cad-symbol", null, "", "Symbol unavailable");
        setDrawing("cad-footprint", null, "", "Footprint unavailable");
    });
}

let cadModelLoad, disposeCadModel;

function updateCadSplitter() {
    if (cadSplitter.hidden) return;
    const maxHeight = Math.max(112, window.innerHeight - 150);
    const height = Math.round(cadPanel.getBoundingClientRect().height);
    cadSplitter.setAttribute("aria-valuemin", "112");
    cadSplitter.setAttribute("aria-valuemax", String(maxHeight));
    cadSplitter.setAttribute("aria-valuenow", String(height));
    cadSplitter.setAttribute("aria-valuetext", `${height} pixels`);
}

function setCadHeight(height, remember = false) {
    if (height === null) {
        cadPanel.style.removeProperty("--cad-height");
    } else {
        const maxHeight = Math.max(112, window.innerHeight - 150);
        height = Math.max(112, Math.min(maxHeight, Math.round(height)));
        cadPanel.style.setProperty("--cad-height", `${height}px`);
    }
    updateCadSplitter();
    if (remember) {
        try {
            if (height === null) localStorage.removeItem(cadHeightKey);
            else localStorage.setItem(cadHeightKey, String(height));
        } catch {}
    }
}

try {
    const savedCadHeight = Number(localStorage.getItem(cadHeightKey));
    if (savedCadHeight >= 112 && Number.isFinite(savedCadHeight)) {
        cadPanel.style.setProperty("--cad-height", `${savedCadHeight}px`);
    }
} catch {}

let cadDrag = null;
cadSplitter.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    cadDrag = { y: event.clientY, height: cadPanel.getBoundingClientRect().height, moved: false };
    cadSplitter.setPointerCapture(event.pointerId);
    cadSplitter.focus({ preventScroll: true });
    cadSplitter.classList.add("dragging");
    event.preventDefault();
});
cadSplitter.addEventListener("pointermove", event => {
    if (!cadDrag || !cadSplitter.hasPointerCapture(event.pointerId) || (event.clientY === cadDrag.y && !cadDrag.moved)) return;
    cadDrag.moved = true;
    setCadHeight(cadDrag.height + cadDrag.y - event.clientY);
});
cadSplitter.addEventListener("lostpointercapture", () => {
    if (cadDrag?.moved && !cadSplitter.hidden) setCadHeight(cadPanel.getBoundingClientRect().height, true);
    cadDrag = null;
    cadSplitter.classList.remove("dragging");
});
cadSplitter.addEventListener("dblclick", () => setCadHeight(null, true));
cadSplitter.addEventListener("keydown", event => {
    const height = cadPanel.getBoundingClientRect().height;
    const maxHeight = Math.max(112, window.innerHeight - 150);
    const heights = { ArrowUp: height + 16, ArrowDown: height - 16, Home: 112, End: maxHeight };
    if (!Object.hasOwn(heights, event.key)) return;
    event.preventDefault();
    setCadHeight(heights[event.key], true);
});
new ResizeObserver(updateCadSplitter).observe(cadPanel);

function setCadMode(showModel) {
    const btn = $("cad-view-3d");
    btn.textContent = showModel ? "2D" : "3D";
    btn.setAttribute("aria-pressed", String(showModel));
    btn.title = showModel ? "Switch to 2D footprint" : "Switch to 3D footprint";
    $("cad-footprint").hidden = showModel;
    $("cad-model").hidden = !showModel;
    const code = active?.part.code || "";
    $("cad-code").textContent = code ? code + (showModel && code in library ? " · Workbench PcbLib" : " · EasyEDA") : "";
}

function stopCadModel() {
    cadModelLoad?.abort();
    disposeCadModel?.();
    cadModelLoad = disposeCadModel = null;
}

$("cad-view-3d").onclick = async () => {
    const selected = active;
    if (!selected) return;
    if (!$("cad-model").hidden) {
        stopCadModel();
        setCadMode(false);
        return;
    }
    setCadMode(true);
    const load = new AbortController();
    cadModelLoad = load;
    const status = $("cad-model-status");
    status.textContent = "Loading 3D model…";
    try {
        const code = selected.part.code;
        const payload = await rpc("model3d", { code, installed: code in library });
        if (load.signal.aborted) return;
        if (!payload?.models.length) {
            status.textContent = "No 3D model available.";
            return;
        }
        const { showModel } = await import("./preview3d/viewer.js?v=pcb-2");
        if (load.signal.aborted) return;
        const dispose = await showModel($("cad-viewport"), payload, load.signal);
        if (load.signal.aborted) {
            dispose();
            return;
        }
        disposeCadModel = dispose;
        status.textContent = "Drag: rotate · Right-drag: pan · Scroll: zoom";
    } catch (error) {
        if (!load.signal.aborted) status.textContent = error.message || "Could not load the 3D model.";
    }
};

function showPhotos(gallery, part, urls) {
    if (!Array.isArray(urls) || !urls.length) return;
    let index = 0;
    const anchor = make("a", "", "picture");
    anchor.target = "_blank";
    anchor.rel = "noopener";
    const photo = make("img");
    photo.alt = `${part.mpn || part.code} product photo`;
    photo.onerror = () => {
        photo.alt = "Product image unavailable";
    };
    anchor.append(photo);
    const nav = make("div", "", "actions note");
    const previous = make("button", "‹", "icon"), next = make("button", "›", "icon");
    previous.setAttribute("aria-label", "Previous product image");
    next.setAttribute("aria-label", "Next product image");
    const position = make("span");
    nav.append(previous, position, next);
    function show() {
        photo.src = anchor.href = urls[index];
        position.textContent = `Image ${index + 1} / ${urls.length}`;
        previous.disabled = index === 0;
        next.disabled = index >= urls.length - 1;
    }
    previous.onclick = () => { if (index) { index--; show(); } };
    next.onclick = () => { if (index + 1 < urls.length) { index++; show(); } };
    gallery.append(anchor, nav);
    show();
}

function partOperations(part) {
    return part.code in library
        ? [["Place", "place"], ["Re-import", "reimport"], ["Remove from Library", "remove"]]
        : [["Add to Library", "add"], ["Add to Library and Place", "addAndPlace"]];
}

function renderPartActions(container, part) {
    container.replaceChildren(...partOperations(part).map(([label, operation]) => {
        const button = make("button", label, operation === "place" || operation === "addAndPlace" ? "primary" : "");
        button.type = "button";
        button.disabled = working || !libraryAvailable;
        if (!libraryAvailable) button.title = "Configure the library integration to enable this action.";
        button.onclick = () => changePart(part, operation);
        return button;
    }));
}

function setWorking(value) {
    working = value;
    $("refresh").disabled = value;
    $("open-settings").disabled = value;
    $("open-library-project").disabled = value;
    for (const button of detail.querySelectorAll(".part-actions button")) button.disabled = value || !libraryAvailable;
}

async function changePart(part, operation) {
    if (working) return;
    if (operation === "remove" && !window.confirm(`Remove ${part.code} from LCSC.IntLib?`)) return;
    if (operation === "reimport" && !window.confirm(`Re-import ${part.code} from EasyEDA and overwrite its symbol in LCSC.IntLib?`)) return;
    setWorking(true);
    const reimport = operation === "reimport";
    const action = operation === "place" ? "place" : operation === "remove" ? "remove" : "add";
    const placeAfterAdd = operation === "addAndPlace";
    const busyText = action === "place" ? "Starting placement in Altium…" : action === "remove" ? "Removing from library…" : reimport ? "Re-importing from EasyEDA…" : "Adding to library…";
    setStatus(`${part.code} · ${busyText}`);
    try {
        const response = await rpc(action, { code: part.code, placeAfterAdd, reimport }, progress => setStatus(progress));
        if (action === "add") {
            library[part.code] ??= {};
            try {
                const updated = await rpc("installed");
                library[part.code] = updated[part.code] || library[part.code];
            } catch {
                // A successful import is enough to enable placement while the index reloads.
            }
            const mark = result.querySelector(`[data-code="${part.code}"] .library-mark`);
            if (mark) mark.textContent = "In library";
            if (active?.part.code === part.code) {
                stopCadModel();
                setCadMode(false);
                active.refreshOverview?.();
                renderPartActions(detail.querySelector(".part-actions"), part);
            }
        } else if (action === "remove") {
            delete library[part.code];
            const mark = result.querySelector(`[data-code="${part.code}"] .library-mark`);
            if (mark) mark.textContent = "";
            if (onlyInstalled) {
                await search(page);
            } else if (active?.part.code === part.code) {
                stopCadModel();
                setCadMode(false);
                active.refreshOverview?.();
                renderPartActions(detail.querySelector(".part-actions"), part);
            }
        }
        if (response.placementError) {
            setStatus(`${response.message} Placement could not start. ${response.placementError}`, true);
        } else if (placeAfterAdd && typeof response === "string") {
            setStatus(`${response} Select Place to start placement.`, true);
        } else {
            setStatus(response.message || response);
        }
    } catch (error) {
        setStatus(error.message, true);
    } finally {
        setWorking(false);
    }
}

function renderRecommendations() {
    const bar = $("recommended-filters");
    bar.replaceChildren(...recommendations.map(([key, label]) => {
        const count = criteria.selected[key]?.length || 0;
        const button = make("button", count ? `${label} (${format.format(count)}) ▾` : `${label} ▾`);
        button.type = "button";
        button.classList.toggle("applied", count > 0 || Boolean(criteria.ranges[key]));
        button.setAttribute("aria-haspopup", "dialog");
        button.onclick = () => openFilters({ key, label });
        return button;
    }));
    bar.hidden = recommendations.length === 0;
}

async function loadRecommendations() {
    const id = ++recommendationsId;
    const family = $("family").value;
    const subgroup = $("subgroup").value;
    recommendations = [];
    renderRecommendations();
    if (!family) return;
    try {
        const suggestions = await rpc("keys", { family, subgroup, recommended: true });
        if (id !== recommendationsId) return;
        recommendations = suggestions.filter(pair => Array.isArray(pair) && pair.length === 2);
        renderChips();
    } catch {
        // All Filters remains available if recommendations cannot be loaded.
    }
}

function renderChips() {
    renderRecommendations();
    const chips = $("chips");
    chips.replaceChildren();
    const selected = criteria.selected || {};
    for (const [key, values] of Object.entries(selected)) {
        if (!Array.isArray(values) || !values.length) continue;
        const caption = labels[key] || key;
        const value = values.length > 1 ? `${values.length} values` : values[0];
        const chip = make("button", `${caption} · ${value} ×`, "chip");
        chip.onclick = () => {
            delete selected[key];
            saveCategoryFilters();
            renderChips();
            search();
        };
        chips.append(chip);
    }
    chips.hidden = chips.childElementCount === 0;
}

async function openFilters(preset = null) {
    const id = ++facetId;
    quickFacet = preset?.key || null;
    edit = Object.fromEntries(Object.entries(criteria.selected || {}).map(([key, values]) => [key, [...values]]));
    $("filter-title").textContent = preset?.label || "All Filters";
    $("facet-key").hidden = Boolean(preset);
    $("facet-key").replaceChildren();
    $("facet-query").value = "";
    $("facet-options").replaceChildren();
    $("facet-page").textContent = "Loading…";
    $("facet-prev").disabled = $("facet-next").disabled = true;
    $("apply-filter").disabled = false;
    dialog.showModal();
    if (preset) {
        $("facet-query").focus();
        loadFacet();
        return;
    }
    try {
        const keys = await rpc("keys", filters());
        if (id !== facetId || !dialog.open) return;
        $("facet-key").replaceChildren(...keys.map(key => option(key, labels[key] || key)));
        loadFacet();
    } catch (error) {
        if (id === facetId && dialog.open) $("facet-page").textContent = error.message;
    }
}

function queueFacet() {
    clearTimeout(facetTimer);
    ++facetId;
    facetTimer = setTimeout(() => loadFacet(), 175);
}

async function loadFacet(target = 0) {
    clearTimeout(facetTimer);
    const key = quickFacet || $("facet-key").value;
    if (!key) return;
    const id = ++facetId;
    $("facet-page").textContent = "Searching values…";
    $("facet-prev").disabled = $("facet-next").disabled = true;
    try {
        const found = await rpc("facet", { ...filters(true), key, term: $("facet-query").value.trim(), page: target });
        if (id !== facetId || !dialog.open) return;
        facetPage = target;
        $("facet-options").replaceChildren();
        for (const [value, count] of found.options) {
            const label = make("label");
            const check = make("input");
            check.type = "checkbox";
            check.checked = (edit[key] || []).includes(value);
            check.onchange = () => {
                const choices = new Set(edit[key] || []);
                if (check.checked) choices.add(value);
                else choices.delete(value);
                if (choices.size) edit[key] = [...choices];
                else delete edit[key];
            };
            label.append(check, make("span", value), make("small", count > 0 ? format.format(count) : ""));
            $("facet-options").append(label);
        }
        if (!found.options.length) $("facet-options").append(make("p", "No matching values.", "note"));
        $("facet-page").textContent = `Page ${format.format(target + 1)}`;
        $("facet-prev").disabled = target === 0;
        $("facet-next").disabled = !found.more;
    } catch (error) {
        if (id === facetId) $("facet-page").textContent = error.message;
    }
}

function switchMode(mode) {
    if ((onlyInstalled || onlyFavorites) && mode === "catalog") {
        $("query").value = categoryStates.get($("family").value)?.query || "";
    }
    onlyInstalled = mode === "installed";
    onlyFavorites = mode === "favorites";
    $("catalog").setAttribute("aria-pressed", String(mode === "catalog"));
    $("favorites").setAttribute("aria-pressed", String(mode === "favorites"));
    $("installed").setAttribute("aria-pressed", String(mode === "installed"));
    $("catalog-filters").hidden = mode !== "catalog";
    search();
}

$("catalog").onclick = () => switchMode("catalog");
$("favorites").onclick = () => switchMode("favorites");
$("installed").onclick = async () => {
    try { library = await rpc("installed"); }
    catch (error) { setStatus(error.message, true); }
    switchMode("installed");
};
$("query").addEventListener("input", scheduleSearch);
$("family").onchange = () => { restoreCategoryFilters(); changeCategory(); };
$("subgroup").onchange = () => {
    if (temporaryCategoryView) {
        const saved = categoryStates.get($("family").value);
        $("query").value = saved?.query || "";
        $("basic-only").checked = Boolean(saved?.basicOnly);
    }
    restoreScopeFilters();
    changeCategory();
};
function changeCategory(focusCode = "") {
    saveCategoryFilters();
    loadRecommendations();
    renderChips();
    search(0, focusCode);
}
$("sort").onchange = () => search();
$("in-stock-only").onchange = () => {
    try { localStorage.setItem(inStockKey, String($("in-stock-only").checked)); } catch {}
    search(0);
};
$("basic-only").onchange = () => { saveCategoryFilters(); search(); };
$("previous").onclick = () => search(page - 1);
$("next").onclick = () => search(page + 1);
$("filter-button").onclick = () => openFilters();
$("clear-category-filters").onclick = () => {
    categoryStates.delete($("family").value);
    restoreCategoryFilters();
    changeCategory();
};
$("close-filter").onclick = () => dialog.close();
$("close-zoom").onclick = () => cadZoom.close();
cadZoom.addEventListener("close", () => $("cad-zoom-image").replaceChildren());
$("facet-key").onchange = () => loadFacet();
$("facet-query").oninput = () => {
    if (!quickFacet && !$("facet-key").value) return;
    queueFacet();
};
$("facet-prev").onclick = () => loadFacet(facetPage - 1);
$("facet-next").onclick = () => loadFacet(facetPage + 1);
$("clear-filter").onclick = () => {
    if (quickFacet) delete edit[quickFacet];
    else edit = {};
    loadFacet();
};
$("apply-filter").onclick = () => {
    criteria = { selected: edit };
    saveCategoryFilters();
    dialog.close();
    renderChips();
    search();
};
dialog.addEventListener("close", () => { ++facetId; clearTimeout(facetTimer); });
$("open-library-project").onclick = async () => {
    const button = $("open-library-project");
    button.disabled = true;
    try {
        await rpc("openLibraryProject");
        setStatus("Edit LCSC.SchLib or LCSC.PcbLib, then save. Workbench compiles library changes automatically.");
    } catch (error) {
        setStatus(error.message, true);
    } finally {
        button.disabled = working;
    }
};

const settingsDialog = $("settings");
const libraryFolder = $("library-folder");
const footprintsFolder = $("footprints-folder");
let savedSettings;
let settingsLoad = 0;
let savingSettings = false;

function settingsStatus(text, isError = false) {
    const status = $("settings-status");
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle("error", isError);
}

function updateLibraryPath() {
    const folder = libraryFolder.value.trim();
    $("library-file").value = folder === savedSettings.publications
        ? savedSettings.libraryFile
        : folder ? folder.replace(/[\\/]+$/, "") + "\\Current\\LCSC.IntLib" : "";
}

$("open-settings").onclick = async () => {
    if (working || settingsDialog.open) return;
    $("settings-fields").disabled = true;
    $("save-settings").disabled = $("reset-settings").disabled = true;
    const request = ++settingsLoad;
    settingsStatus("Loading settings…");
    settingsDialog.showModal();
    try {
        const current = await rpc("settings");
        if (request !== settingsLoad || !settingsDialog.open) return;
        savedSettings = current;
        const locked = savedSettings.libraryLocationLocked;
        libraryFolder.value = savedSettings.publications;
        libraryFolder.readOnly = locked;
        footprintsFolder.value = savedSettings.footprints;
        $("browse-library").disabled = locked;
        $("library-location-help").textContent = locked
            ? "The library location is fixed after the first import."
            : "Choose an empty folder on a local NTFS drive before the first import.";
        updateLibraryPath();
        $("settings-fields").disabled = false;
        $("save-settings").disabled = $("reset-settings").disabled = false;
        settingsStatus("");
    } catch (error) {
        if (request === settingsLoad && settingsDialog.open) settingsStatus(error.message, true);
    }
};
libraryFolder.addEventListener("input", updateLibraryPath);
$("theme-select").addEventListener("change", event => applyTheme(event.target.value));
$("open-library-folder").onclick = async () => {
    try {
        await rpc("openFolder", { path: libraryFolder.value.trim() || $("library-file").value.trim() });
    } catch (error) {
        settingsStatus(error.message, true);
    }
};

for (const [button, field] of [["browse-library", libraryFolder], ["browse-footprints", footprintsFolder]]) {
    $(button).onclick = async () => {
        try {
            const folder = await rpc("chooseFolder", { path: field.value });
            if (folder) {
                field.value = folder;
                updateLibraryPath();
            }
        } catch (error) {
            settingsStatus(error.message, true);
        }
    };
}

$("reset-settings").onclick = () => {
    if (!savedSettings.libraryLocationLocked) libraryFolder.value = savedSettings.defaultPublications;
    footprintsFolder.value = savedSettings.defaultFootprints;
    updateLibraryPath();
    settingsStatus("");
};
$("cancel-settings").onclick = () => settingsDialog.close();
settingsDialog.addEventListener("cancel", event => {
    if (savingSettings) event.preventDefault();
});
$("settings-form").onsubmit = async event => {
    event.preventDefault();
    if (savingSettings || $("save-settings").disabled) return;
    savingSettings = true;
    $("settings-fields").disabled = true;
    $("save-settings").disabled = $("reset-settings").disabled = $("cancel-settings").disabled = true;
    settingsStatus("Saving settings…");
    try {
        await rpc("settings", { save: true, publications: libraryFolder.value.trim(), footprints: footprintsFolder.value.trim() });
        settingsDialog.close();
        setStatus("Settings saved.");
    } catch (error) {
        settingsStatus(error.message, true);
    } finally {
        savingSettings = false;
        $("settings-fields").disabled = false;
        $("save-settings").disabled = $("reset-settings").disabled = $("cancel-settings").disabled = false;
    }
};

$("refresh").onclick = async () => {
    if (working) return;
    setStatus("Refreshing live JLCPCB data…");
    try {
        await rpc("refresh");
        try { library = await rpc("installed"); } catch {}
        await search(page);
        setStatus("Live JLCPCB results refreshed.");
    } catch (error) {
        setStatus(error.message, true);
    }
};
wide.addEventListener("change", positionDetail);
document.addEventListener("keydown", event => {
    if (event.ctrlKey && event.key.toLowerCase() === "f" && !dialog.open && !settingsDialog.open) {
        event.preventDefault();
        $("query").focus();
    }
});
boot().catch(error => setStatus(error.message, true));
