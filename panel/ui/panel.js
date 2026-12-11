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
let countId = 0;
let recommendationsId = 0;
let recommendations = [];
let quickFacet = null;
let searchTimer;
let facetTimer;
let countTimer;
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

let activePcbFolder = "";
function applyDocumentContext(ctx) {
    const pcbActive = Boolean(ctx?.pcbActive);
    const stackupActive = Boolean(ctx?.stackupActive ?? ctx?.pcbActive);
    activePcbFolder = typeof ctx?.pcbFolder === "string" ? ctx.pcbFolder : "";
    const rulesBtn = $("open-rules");
    if (rulesBtn) rulesBtn.hidden = !pcbActive;
    const stackupBtn = $("open-stackup");
    if (stackupBtn) stackupBtn.hidden = !stackupActive;
}

bridge?.addEventListener("message", ({ data }) => {
    if (data.event === "documentContext") {
        applyDocumentContext(data);
        return;
    }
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
    familyLabels = summary.familyLabels || {};
    for (const [family, subgroup, count] of summary.groups) {
        if (!familyGroups.has(family)) familyGroups.set(family, []);
        if (subgroup) familyGroups.get(family).push([subgroup, count]);
    }
    $("family").replaceChildren(option("", "All categories"));
    const families = [...familyGroups.keys()].map(key => [key, familyLabels[key] || key]);
    for (const [key, label] of families.sort((a, b) => a[1].localeCompare(b[1], "en"))) {
        $("family").append(option(key, label));
    }
    $("family").value = familyGroups.has(lastFamily) ? lastFamily : "";
    restoreCategoryFilters();
    loadRecommendations();
    renderChips();
    if (summary.libraryError) setStatus(summary.libraryError);
    rpc("documentContext").then(applyDocumentContext).catch(() => {});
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

let familyLabels = {};
const libGroups = new Map();

function renderLibrarySubgroups(previous = "") {
    const fam = $("lib-family").value;
    const entry = libGroups.get(fam);
    const available = entry ? entry.subs : [];
    const dropdown = $("lib-subgroup");
    const totalInFam = entry ? entry.total : 0;
    dropdown.replaceChildren(option("", totalInFam ? `All subcategories (${format.format(totalInFam)})` : "All subcategories"));
    for (const [label, count] of [...available].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
        dropdown.append(option(label, `${label} (${format.format(count)})`));
    }
    dropdown.value = available.some(([value]) => value === previous) ? previous : "";
    dropdown.hidden = !fam || available.length <= 1;
}

function renderLibraryCategories(categories) {
    if (!Array.isArray(categories)) return;
    const prevFam = $("lib-family").value;
    const prevSub = $("lib-subgroup").value;
    libGroups.clear();
    let totalAll = 0;
    for (const [family, subgroup, count] of categories) {
        const n = Number(count) || 0;
        totalAll += n;
        if (!libGroups.has(family)) libGroups.set(family, { total: 0, subs: [] });
        const bucket = libGroups.get(family);
        bucket.total += n;
        if (subgroup) bucket.subs.push([subgroup, n]);
    }
    const famSelect = $("lib-family");
    famSelect.replaceChildren(option("", totalAll ? `All categories (${format.format(totalAll)})` : "All categories"));
    const families = [...libGroups.entries()].map(([key, info]) => [key, familyLabels[key] || key, info.total]);
    for (const [key, label, count] of families.sort((a, b) => a[1].localeCompare(b[1], "en"))) {
        famSelect.append(option(key, `${label} (${format.format(count)})`));
    }
    famSelect.value = libGroups.has(prevFam) ? prevFam : "";
    renderLibrarySubgroups(prevSub);
}

function filters(forFacet = false) {
    const sortSource = onlyInstalled ? $("lib-sort") : $("sort");
    const [sort, dir] = sortSource.value.split(":");
    const hideCatalogFilters = onlyInstalled || onlyFavorites;
    return {
        query: $("query").value.trim(), onlyInstalled, onlyFavorites,
        favoriteCodes: onlyFavorites ? [...favorites] : undefined,
        family: onlyInstalled ? $("lib-family").value : (hideCatalogFilters ? "" : $("family").value),
        subgroup: onlyInstalled ? $("lib-subgroup").value : (hideCatalogFilters ? "" : $("subgroup").value),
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
        if (onlyInstalled && Array.isArray(found.categories)) {
            const hadFam = $("lib-family").value;
            renderLibraryCategories(found.categories);
            if (hadFam && !$("lib-family").value) {
                await search(0);
                return;
            }
        }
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
    const designatorWrap = make("div", "", "designator-cell");
    const designatorInput = make("input", "", "designator-input");
    designatorInput.type = "text";
    designatorInput.setAttribute("list", "designator-presets");
    designatorInput.maxLength = 16;
    designatorInput.placeholder = "…";
    designatorInput.spellcheck = false;
    designatorInput.autocomplete = "off";
    designatorInput.setAttribute("aria-label", "Schematic designator");
    designatorInput.title = "Schematic designator (e.g. U?, IC?, J?). Edit before Add / Re-import.";
    const designatorOrigin = make("span", "", "designator-origin");
    designatorWrap.append(designatorInput, designatorOrigin);
    selected.defaultDesignator = "";
    selected.customDesignator = "";
    const syncDesignatorHint = () => {
        const val = designatorInput.value.trim();
        const def = selected.defaultDesignator;
        if (def && val && val.toUpperCase() !== def.toUpperCase()) {
            designatorOrigin.textContent = `(LCSC: ${def})`;
        } else {
            designatorOrigin.textContent = "";
        }
    };
    designatorInput.addEventListener("input", () => {
        const raw = designatorInput.value.trim();
        selected.customDesignator = raw && raw.toUpperCase() !== selected.defaultDesignator.toUpperCase() ? raw : "";
        syncDesignatorHint();
    });
    designatorInput.addEventListener("blur", () => {
        const raw = designatorInput.value.trim();
        if (raw && !raw.endsWith("?") && /^[A-Za-z][A-Za-z0-9_]{0,14}$/.test(raw)) {
            designatorInput.value = raw + "?";
        }
        const normalized = designatorInput.value.trim();
        selected.customDesignator = normalized && normalized.toUpperCase() !== selected.defaultDesignator.toUpperCase() ? normalized : "";
        syncDesignatorHint();
    });
    selected.setDefaultDesignator = (value) => {
        selected.defaultDesignator = value || "";
        designatorInput.placeholder = value || "U?";
        if (!selected.customDesignator && value) {
            designatorInput.value = value;
        }
        syncDesignatorHint();
    };
    const renderOverview = () => {
        overview.replaceChildren();
        const currentExisting = library[part.code];
        const items = [["MPN", part.mpn], ["Package", part.package], ["JLCPCB class", part.part_class],
            ["Category", part.subcategory], ["PCB model", currentExisting?.models?.join(", ")], ["Description", part.description]];
        for (const [label, value] of items) if (value) overview.append(make("dt", label), make("dd", value));
        const desigDd = make("dd");
        desigDd.append(designatorWrap);
        overview.append(make("dt", "Designator"), desigDd);
    };
    selected.refreshOverview = renderOverview;
    renderOverview();
    const live = make("div", "Checking live JLCPCB stock…", "live");
    const link = make("a", "LCSC product page", "note");
    link.href = `https://www.lcsc.com/product-detail/${part.code}.html`;
    link.target = "_blank";
    link.rel = "noopener";
    const mediaRow = make("div", "", "detail-media-row");
    const gallery = make("div", "", "detail-gallery");
    const pricing = make("div", "", "detail-pricing");
    pricing.append(live, link);
    mediaRow.append(gallery, pricing);
    detail.replaceChildren(heading, overview, productSpecifications(part.specs), mediaRow);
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
    renderPinCrossProbe();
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
    cancelModel3dPrefetch();
    stopCadModel();
    setCadMode(false);
    cadSymbols = [];
    cadSymbolIndex = 0;
    cadSymbolPins = [];
    cadFootprintPads = null;
    hoveredPinNum = lockedPinNum = null;
    closePinList();
    renderPinCrossProbe();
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

function attachPanZoom(stage, { maxScale = 14, onChange = null, onClick = null, panButtons = [0] } = {}) {
    let scale = 1, tx = 0, ty = 0;
    let drag = null;
    let suppressClick = false;
    let suppressContext = false;
    const getImg = () => stage.querySelector("img");
    const apply = () => {
        const img = getImg();
        scale = Math.max(1, Math.min(maxScale, scale));
        if (!img || scale <= 1.005) {
            scale = 1;
            tx = 0;
            ty = 0;
            if (img) {
                img.style.width = "";
                img.style.height = "";
                img.style.transform = "";
            }
        } else {
            const w = stage.clientWidth || 1;
            const h = stage.clientHeight || 1;
            tx = Math.min(0, Math.max(w * (1 - scale), tx));
            ty = Math.min(0, Math.max(h * (1 - scale), ty));
            img.style.width = `${scale * 100}%`;
            img.style.height = `${scale * 100}%`;
            img.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px)`;
        }
        stage.classList.toggle("is-zoomed", scale > 1.005);
        onChange?.(scale);
    };
    const zoomAt = (factor, clientX, clientY) => {
        if (!getImg()) return;
        const rect = stage.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const mx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
        const my = clientY !== undefined ? clientY - rect.top : rect.height / 2;
        const ux = (mx - tx) / scale;
        const uy = (my - ty) / scale;
        scale = Math.max(1, Math.min(maxScale, scale * factor));
        tx = mx - ux * scale;
        ty = my - uy * scale;
        apply();
    };
    const reset = () => {
        scale = 1;
        tx = 0;
        ty = 0;
        apply();
    };
    stage.addEventListener("wheel", event => {
        if (!getImg()) return;
        event.preventDefault();
        zoomAt(event.deltaY < 0 ? 1.24 : 1 / 1.24, event.clientX, event.clientY);
    }, { passive: false });
    stage.addEventListener("pointerdown", event => {
        if (!event.isPrimary || !panButtons.includes(event.button) || !getImg() || scale <= 1.005) return;
        drag = { x: event.clientX, y: event.clientY, tx, ty, moved: false, button: event.button };
        stage.setPointerCapture(event.pointerId);
        stage.classList.add("is-dragging");
        event.preventDefault();
    });
    stage.addEventListener("pointermove", event => {
        if (!drag || !stage.hasPointerCapture(event.pointerId)) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
        if (drag.moved) {
            tx = drag.tx + dx;
            ty = drag.ty + dy;
            apply();
        }
    });
    const endDrag = () => {
        if (drag?.moved) {
            if (drag.button === 0) suppressClick = true;
            if (drag.button === 2) suppressContext = true;
        }
        drag = null;
        stage.classList.remove("is-dragging");
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("lostpointercapture", endDrag);
    stage.addEventListener("contextmenu", event => {
        if (suppressContext) {
            suppressContext = false;
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    });
    stage.addEventListener("dblclick", event => {
        if (!getImg()) return;
        event.preventDefault();
        reset();
    });
    stage.addEventListener("click", event => {
        if (suppressClick) {
            suppressClick = false;
            return;
        }
        onClick?.(event);
    });
    new ResizeObserver(apply).observe(stage);
    return {
        zoomAt,
        reset,
        getScale: () => scale,
        getTransform: () => ({ scale, tx, ty }),
        isDragging: () => Boolean(drag?.moved),
    };
}

let cadSymbolPins = [];
let cadFootprintPads = null;
let hoveredPinNum = null;
let lockedPinNum = null;

const SVG_NS = "http://www.w3.org/2000/svg";
const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
};

function pinTokens(value) {
    return String(value || "").toUpperCase().split(/[,/\s]+/).filter(Boolean);
}

function pinsMatch(a, b) {
    const sa = String(a || "").trim().toUpperCase();
    const sb = String(b || "").trim().toUpperCase();
    if (!sa || !sb) return false;
    if (sa === sb) return true;
    const ta = pinTokens(sa);
    const tb = pinTokens(sb);
    return ta.some(x => tb.includes(x));
}

function stageProjection(stage, panZoom, viewBox) {
    if (!Array.isArray(viewBox) || viewBox.length !== 4) return null;
    const [vbX, vbY, vbW, vbH] = viewBox;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh || vbW <= 0 || vbH <= 0) return null;
    const { scale, tx, ty } = panZoom.getTransform();
    const imgW = sw * scale;
    const imgH = sh * scale;
    const fit = Math.min(imgW / vbW, imgH / vbH);
    const offX = tx + (imgW - vbW * fit) / 2;
    const offY = ty + (imgH - vbH * fit) / 2;
    return {
        fit,
        toPx: (x, y) => [offX + (x - vbX) * fit, offY + (y - vbY) * fit],
        toSvg: (px, py) => [vbX + (px - offX) / fit, vbY + (py - offY) / fit],
    };
}

function pointToSegDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-6) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
    return Math.hypot(px - (x1 + dx * t), py - (y1 + dy * t));
}

function allSymbolPinsFlat() {
    const out = [];
    cadSymbolPins.forEach((part, partIdx) => {
        for (const pin of part?.pins || []) {
            if (pin?.num) out.push({ ...pin, partIdx });
        }
    });
    return out;
}

function lookupPinInfo(pinNum) {
    const all = allSymbolPinsFlat();
    const onCur = all.find(p => p.partIdx === cadSymbolIndex && pinsMatch(p.num, pinNum));
    if (onCur) return onCur;
    return all.find(p => pinsMatch(p.num, pinNum)) || null;
}

function hitTestSymbolPin(clientX, clientY) {
    const meta = cadSymbolPins[cadSymbolIndex];
    if (!meta?.pins?.length) return null;
    const stage = $("cad-symbol");
    const proj = stageProjection(stage, symPanZoom, meta.viewBox);
    if (!proj) return null;
    const rect = stage.getBoundingClientRect();
    const [sx, sy] = proj.toSvg(clientX - rect.left, clientY - rect.top);
    const maxDist = Math.max(8, 15 / proj.fit);
    let best = null;
    let bestDist = maxDist;
    for (const pin of meta.pins) {
        const dx = pin.x2 - pin.x;
        const dy = pin.y2 - pin.y;
        const ex = pin.x2 + dx * 0.6;
        const ey = pin.y2 + dy * 0.6;
        const d = pointToSegDist(sx, sy, pin.x, pin.y, ex, ey);
        if (d < bestDist) {
            bestDist = d;
            best = pin;
        }
    }
    return best;
}

function hitTestFootprintPad(clientX, clientY) {
    if (!cadFootprintPads?.pads?.length || !$("cad-model").hidden) return null;
    const stage = $("cad-footprint");
    const proj = stageProjection(stage, fpPanZoom, cadFootprintPads.viewBox);
    if (!proj) return null;
    const rect = stage.getBoundingClientRect();
    const [sx, sy] = proj.toSvg(clientX - rect.left, clientY - rect.top);
    const margin = Math.max(0.15, 7 / proj.fit);
    let best = null;
    let bestDist = Infinity;
    for (const pad of cadFootprintPads.pads) {
        if (!pad.num) continue;
        const rad = -((pad.rot || 0) * Math.PI) / 180;
        const dx = sx - pad.x;
        const dy = sy - pad.y;
        const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
        const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
        const hw = pad.w / 2 + margin;
        const hh = pad.h / 2 + margin;
        if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) {
            const dist = Math.hypot(lx, ly);
            if (dist < bestDist) {
                bestDist = dist;
                best = pad;
            }
        }
    }
    return best;
}

function renderPinCrossProbe() {
    const symOverlay = $("cad-symbol-overlay");
    const fpOverlay = $("cad-footprint-overlay");
    const symTip = $("cad-symbol-pin-tip");
    const fpTip = $("cad-footprint-pin-tip");
    symOverlay.replaceChildren();
    fpOverlay.replaceChildren();

    const pinNum = hoveredPinNum ?? lockedPinNum;
    const isLocked = hoveredPinNum === null && lockedPinNum !== null;
    const color = isLocked ? "#fbbf24" : "#00d8ff";
    const fill = isLocked ? "rgba(251, 191, 36, 0.24)" : "rgba(0, 216, 255, 0.24)";

    for (const row of $("cad-pin-list").querySelectorAll(".cad-pin-row")) {
        const match = pinNum !== null && pinsMatch(row.dataset.pin, pinNum);
        row.classList.toggle("active", match && !isLocked);
        row.classList.toggle("locked", match && isLocked);
    }

    if (!pinNum) {
        symTip.hidden = true;
        fpTip.hidden = true;
        cadViewer?.setHighlightedPin?.(null, false);
        return;
    }

    const info = lookupPinInfo(pinNum);
    const pinLabel = info?.name ? `Pin ${pinNum} · ${info.name}` : `Pin ${pinNum}`;
    const padLabel = info?.name ? `Pad ${pinNum} · ${info.name}` : `Pad ${pinNum}`;

    const symMeta = cadSymbolPins[cadSymbolIndex];
    const symProj = symMeta ? stageProjection($("cad-symbol"), symPanZoom, symMeta.viewBox) : null;
    let matchedOnCurSym = false;
    if (symProj) {
        for (const pin of symMeta.pins || []) {
            if (!pinsMatch(pin.num, pinNum)) continue;
            matchedOnCurSym = true;
            const [x1, y1] = symProj.toPx(pin.x, pin.y);
            const [x2, y2] = symProj.toPx(pin.x2, pin.y2);
            symOverlay.append(
                svgEl("line", {
                    x1, y1, x2, y2,
                    stroke: color,
                    "stroke-width": 10,
                    "stroke-linecap": "round",
                    opacity: 0.34,
                }),
                svgEl("line", {
                    x1, y1, x2, y2,
                    stroke: color,
                    "stroke-width": 3,
                    "stroke-linecap": "round",
                }),
                svgEl("circle", {
                    cx: x1, cy: y1, r: 6.5,
                    fill,
                    stroke: color,
                    "stroke-width": 2.2,
                })
            );
        }
    }
    symTip.textContent = (!matchedOnCurSym && info && cadSymbols.length > 1)
        ? `Part ${info.partIdx + 1} · ${pinLabel}`
        : pinLabel;
    symTip.classList.toggle("locked", isLocked);
    symTip.hidden = false;

    const in3d = !$("cad-model").hidden;
    const fpProj = !in3d && cadFootprintPads ? stageProjection($("cad-footprint"), fpPanZoom, cadFootprintPads.viewBox) : null;
    let matchedPad = false;
    if (in3d && cadViewer?.setHighlightedPin) {
        matchedPad = Boolean(cadViewer.setHighlightedPin(pinNum, isLocked));
    } else if (fpProj) {
        for (const pad of cadFootprintPads.pads || []) {
            if (!pinsMatch(pad.num, pinNum)) continue;
            matchedPad = true;
            const [cx, cy] = fpProj.toPx(pad.x, pad.y);
            const pw = Math.max(12, pad.w * fpProj.fit + 6);
            const ph = Math.max(12, pad.h * fpProj.fit + 6);
            const tf = Math.abs(pad.rot || 0) > 0.01 ? `rotate(${pad.rot} ${cx} ${cy})` : "";
            const attrs = {
                x: cx - pw / 2,
                y: cy - ph / 2,
                width: pw,
                height: ph,
                rx: 4,
                ry: 4,
                fill,
                stroke: color,
                "stroke-width": 2.4,
            };
            if (tf) attrs.transform = tf;
            const haloAttrs = {
                x: cx - pw / 2 - 3,
                y: cy - ph / 2 - 3,
                width: pw + 6,
                height: ph + 6,
                rx: 6,
                ry: 6,
                fill: "none",
                stroke: color,
                "stroke-width": 1.6,
                opacity: 0.5,
            };
            if (tf) haloAttrs.transform = tf;
            fpOverlay.append(svgEl("rect", haloAttrs), svgEl("rect", attrs));
        }
    }
    if (matchedPad) {
        fpTip.textContent = padLabel;
        fpTip.classList.toggle("locked", isLocked);
        fpTip.hidden = false;
    } else {
        fpTip.hidden = true;
    }
}

function naturalPinCompare(a, b) {
    const na = Number(a.num), nb = Number(b.num);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.num).localeCompare(String(b.num), undefined, { numeric: true, sensitivity: "base" });
}

function closePinList() {
    $("cad-pin-list").hidden = true;
    $("cad-pins-btn").setAttribute("aria-pressed", "false");
}

function populatePinList() {
    const btn = $("cad-pins-btn");
    const box = $("cad-pin-list");
    const pins = allSymbolPinsFlat().sort(naturalPinCompare);
    if (!pins.length) {
        btn.hidden = true;
        closePinList();
        return;
    }
    btn.textContent = `Pins (${pins.length})`;
    btn.hidden = false;
    const rowsWrap = make("div", "", "cad-pin-rows");
    const renderRows = (filterText = "") => {
        const needle = filterText.trim().toLowerCase();
        rowsWrap.replaceChildren();
        for (const pin of pins) {
            if (needle && !`${pin.num} ${pin.name}`.toLowerCase().includes(needle)) continue;
            const row = make("button", "", "cad-pin-row");
            row.type = "button";
            row.dataset.pin = pin.num;
            row.append(make("strong", pin.num), make("span", pin.name || `Pin ${pin.num}`));
            if (cadSymbols.length > 1) row.append(make("em", `P${pin.partIdx + 1}`));
            row.onmouseenter = () => {
                hoveredPinNum = pin.num;
                renderPinCrossProbe();
            };
            row.onmouseleave = () => {
                if (hoveredPinNum === pin.num) hoveredPinNum = null;
                renderPinCrossProbe();
            };
            row.onclick = () => {
                lockedPinNum = lockedPinNum === pin.num ? null : pin.num;
                if (lockedPinNum && pin.partIdx !== cadSymbolIndex && active) {
                    cadSymbolIndex = pin.partIdx;
                    renderCadSymbol(active.part.code);
                } else {
                    renderPinCrossProbe();
                }
            };
            rowsWrap.append(row);
        }
        renderPinCrossProbe();
    };
    box.replaceChildren();
    if (pins.length > 8) {
        const input = make("input", "", "cad-pin-filter");
        input.type = "search";
        input.placeholder = "Filter pins…";
        input.oninput = () => renderRows(input.value);
        box.append(input);
    }
    box.append(rowsWrap);
    renderRows();
}

$("cad-pins-btn").onclick = () => {
    const box = $("cad-pin-list");
    const open = box.hidden;
    box.hidden = !open;
    $("cad-pins-btn").setAttribute("aria-pressed", String(open));
    if (open) box.querySelector(".cad-pin-filter")?.focus();
};

function formatGridVal(v) {
    return Number(v.toFixed(3)).toString();
}

function pickCadStep(candidates, pxPerUnit) {
    let best = candidates[0];
    for (const c of candidates) {
        best = c;
        if (c * pxPerUnit >= 14) break;
    }
    return best;
}

function applyAlignedGrid(gridEl, stepPx, majorMult, originX, originY) {
    const majorPx = stepPx * majorMult;
    const ox = (originX % majorPx).toFixed(2);
    const oy = (originY % majorPx).toFixed(2);
    const mx = (originX % stepPx).toFixed(2);
    const my = (originY % stepPx).toFixed(2);
    gridEl.style.backgroundSize = `${majorPx.toFixed(2)}px ${majorPx.toFixed(2)}px, ${majorPx.toFixed(2)}px ${majorPx.toFixed(2)}px, ${stepPx.toFixed(2)}px ${stepPx.toFixed(2)}px, ${stepPx.toFixed(2)}px ${stepPx.toFixed(2)}px`;
    gridEl.style.backgroundPosition = `${ox}px ${oy}px, ${ox}px ${oy}px, ${mx}px ${my}px, ${mx}px ${my}px`;
}

function updateSymbolGrid(visible) {
    const gridEl = $("cad-symbol-grid");
    const metricsEl = $("cad-sym-metrics");
    if (!visible) {
        gridEl.hidden = true;
        metricsEl.hidden = true;
        return;
    }
    const symMeta = cadSymbolPins[cadSymbolIndex];
    const proj = symMeta ? stageProjection($("cad-symbol"), symPanZoom, symMeta.viewBox) : null;
    if (!proj) {
        gridEl.hidden = true;
        metricsEl.hidden = true;
        return;
    }
    const unit100 = symMeta.gridUnit || 10;
    const pxPerMil = (unit100 / 100) * proj.fit;
    const stepMil = pickCadStep([25, 50, 100, 200, 400], pxPerMil);
    const stepPx = stepMil * pxPerMil;
    const anchor = symMeta.pins?.[0];
    const [ox, oy] = anchor ? proj.toPx(anchor.x, anchor.y) : proj.toPx(0, 0);
    gridEl.hidden = false;
    applyAlignedGrid(gridEl, stepPx, 5, ox, oy);
    metricsEl.textContent = `Grid ${stepMil} mil`;
    metricsEl.hidden = false;
}

function updateFootprintGrid(visible) {
    const gridEl = $("cad-footprint-grid");
    const metricsEl = $("cad-fp-metrics");
    if (!visible) {
        gridEl.hidden = true;
        metricsEl.hidden = true;
        return;
    }
    const proj = cadFootprintPads ? stageProjection($("cad-footprint"), fpPanZoom, cadFootprintPads.viewBox) : null;
    if (!proj) {
        gridEl.hidden = true;
        metricsEl.hidden = true;
        return;
    }
    const metrics = cadFootprintPads.metrics || {};
    const pitch = Number(metrics.pitch) || 0;
    let candidates, anchorPad;
    if (pitch > 0 && pitch <= 5.08) {
        candidates = [pitch / 4, pitch / 2, pitch, pitch * 2, pitch * 4].filter(v => v >= 0.05);
        anchorPad = cadFootprintPads.pads?.find(p => String(p.num).toUpperCase() === "1") || cadFootprintPads.pads?.[0];
    } else {
        candidates = [0.05, 0.1, 0.2, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0];
        anchorPad = null;
    }
    const stepMm = pickCadStep(candidates, proj.fit);
    const stepPx = stepMm * proj.fit;
    const [ox, oy] = anchorPad ? proj.toPx(anchorPad.x, anchorPad.y) : proj.toPx(0, 0);
    gridEl.hidden = false;
    applyAlignedGrid(gridEl, stepPx, 5, ox, oy);

    const stepMil = stepMm / 0.0254;
    const milStr = Math.abs(stepMil - Math.round(stepMil)) < 0.05 ? String(Math.round(stepMil)) : Number(stepMil.toFixed(1)).toString();
    metricsEl.textContent = `Grid ${formatGridVal(stepMm)} mm (${milStr} mil)`;
    metricsEl.hidden = false;
}

function sync2dZoomChrome() {
    const symReady = !$("cad-symbol").classList.contains("is-disabled");
    $("cad-sym-hint").hidden = !symReady;
    updateSymbolGrid(symReady);

    const fpReady = !$("cad-footprint").hidden && !$("cad-footprint").classList.contains("is-disabled");
    $("cad-fp-hint").hidden = !fpReady;
    $("cad-measure-btn").hidden = !fpReady || !cadFootprintPads;
    updateFootprintGrid(fpReady);
}

const symPanZoom = attachPanZoom($("cad-symbol"), {
    maxScale: 12,
    onChange: () => {
        sync2dZoomChrome();
        renderPinCrossProbe();
    },
    onClick: event => {
        const hit = hitTestSymbolPin(event.clientX, event.clientY);
        lockedPinNum = hit ? (lockedPinNum === hit.num ? null : hit.num) : null;
        renderPinCrossProbe();
    },
});

$("cad-symbol").addEventListener("pointermove", event => {
    if (symPanZoom.isDragging()) return;
    const hit = hitTestSymbolPin(event.clientX, event.clientY);
    $("cad-symbol").classList.toggle("is-pin-hover", Boolean(hit));
    const next = hit ? hit.num : null;
    if (next !== hoveredPinNum) {
        hoveredPinNum = next;
        renderPinCrossProbe();
    }
});
$("cad-symbol").addEventListener("pointerleave", () => {
    $("cad-symbol").classList.remove("is-pin-hover");
    if (hoveredPinNum !== null) {
        hoveredPinNum = null;
        renderPinCrossProbe();
    }
});

const fpPanZoom = attachPanZoom($("cad-footprint"), {
    maxScale: 14,
    onChange: () => {
        sync2dZoomChrome();
        renderPinCrossProbe();
    },
    onClick: event => {
        const hit = hitTestFootprintPad(event.clientX, event.clientY);
        lockedPinNum = hit ? (lockedPinNum === hit.num ? null : hit.num) : null;
        if (lockedPinNum && active && cadSymbols.length > 1) {
            const info = lookupPinInfo(lockedPinNum);
            if (info && info.partIdx !== cadSymbolIndex) {
                cadSymbolIndex = info.partIdx;
                renderCadSymbol(active.part.code);
                return;
            }
        }
        renderPinCrossProbe();
    },
});

$("cad-footprint").addEventListener("pointermove", event => {
    if (fpPanZoom.isDragging()) return;
    const hit = hitTestFootprintPad(event.clientX, event.clientY);
    $("cad-footprint").classList.toggle("is-pin-hover", Boolean(hit));
    const next = hit ? hit.num : null;
    if (next !== hoveredPinNum) {
        hoveredPinNum = next;
        renderPinCrossProbe();
    }
});
$("cad-footprint").addEventListener("pointerleave", () => {
    $("cad-footprint").classList.remove("is-pin-hover");
    if (hoveredPinNum !== null) {
        hoveredPinNum = null;
        renderPinCrossProbe();
    }
});

let measureMeta = null;
let measureSnapPoints = [];
let measureSnapEnabled = true;
const measureUnitModes = ["both", "mm", "mil"];
let measureUnitIndex = 0;
let measureStart = null;
let measureCursor = null;
let measurements = [];
let measureGridInfo = { stepMm: 0.5, ax: 0, ay: 0 };

function fmtMeasure(mm) {
    const mode = measureUnitModes[measureUnitIndex];
    const mil = mm / 0.0254;
    if (mode === "mm") return `${mm.toFixed(3)} mm`;
    if (mode === "mil") return `${mil.toFixed(1)} mil`;
    return `${mm.toFixed(3)} mm (${mil.toFixed(1)} mil)`;
}

function fmtShortMeasure(mm) {
    const mode = measureUnitModes[measureUnitIndex];
    const mil = mm / 0.0254;
    if (mode === "mil") return `${mil.toFixed(1)} mil`;
    if (mode === "mm") return `${mm.toFixed(3)} mm`;
    return `${mm.toFixed(3)} mm`;
}

function buildMeasureSnapPoints(meta) {
    const pts = [{ x: 0, y: 0, label: "Origin (0, 0)", kind: "origin", prio: 1 }];
    for (const pad of meta?.pads || []) {
        const tag = pad.num ? `Pad ${pad.num}` : "Pad";
        pts.push({ x: pad.x, y: pad.y, label: `${tag} center`, kind: "pad", prio: 0 });
        const hw = (pad.w || 0) / 2;
        const hh = (pad.h || 0) / 2;
        const rad = ((pad.rot || 0) * Math.PI) / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const addRel = (lx, ly, suffix) => {
            pts.push({
                x: pad.x + lx * cos - ly * sin,
                y: pad.y + lx * sin + ly * cos,
                label: `${tag} ${suffix}`,
                kind: "edge",
                prio: 2,
            });
        };
        if (hw > 0.02 && hh > 0.02) {
            addRel(-hw, 0, "edge");
            addRel(hw, 0, "edge");
            addRel(0, -hh, "edge");
            addRel(0, hh, "edge");
            addRel(-hw, -hh, "corner");
            addRel(hw, -hh, "corner");
            addRel(hw, hh, "corner");
            addRel(-hw, hh, "corner");
        }
    }
    for (const h of meta?.holes || []) {
        pts.push({ x: h.x, y: h.y, label: "Hole center", kind: "pad", prio: 0 });
        const r = (h.d || 0) / 2;
        if (r > 0.02) {
            pts.push({ x: h.x - r, y: h.y, label: "Hole edge", kind: "edge", prio: 2 });
            pts.push({ x: h.x + r, y: h.y, label: "Hole edge", kind: "edge", prio: 2 });
            pts.push({ x: h.x, y: h.y - r, label: "Hole edge", kind: "edge", prio: 2 });
            pts.push({ x: h.x, y: h.y + r, label: "Hole edge", kind: "edge", prio: 2 });
        }
    }
    return pts;
}

function updateModalGrid() {
    const gridEl = $("cad-zoom-grid");
    if (!cadZoom.open || !measureMeta) {
        gridEl.hidden = true;
        return;
    }
    const proj = stageProjection($("cad-zoom-image"), modalPanZoom, measureMeta.viewBox);
    if (!proj) {
        gridEl.hidden = true;
        return;
    }
    const pitch = Number(measureMeta.metrics?.pitch) || 0;
    let candidates, anchorPad;
    if (pitch > 0 && pitch <= 5.08) {
        candidates = [pitch / 8, pitch / 4, pitch / 2, pitch, pitch * 2, pitch * 4].filter(v => v >= 0.025);
        anchorPad = measureMeta.pads?.find(p => String(p.num).toUpperCase() === "1") || measureMeta.pads?.[0];
    } else {
        candidates = [0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0];
        anchorPad = null;
    }
    const stepMm = pickCadStep(candidates, proj.fit);
    const stepPx = stepMm * proj.fit;
    const ax = anchorPad ? anchorPad.x : 0;
    const ay = anchorPad ? anchorPad.y : 0;
    measureGridInfo = { stepMm, ax, ay };
    const [ox, oy] = proj.toPx(ax, ay);
    gridEl.hidden = false;
    applyAlignedGrid(gridEl, stepPx, 5, ox, oy);
}

function snapMeasurePoint(clientX, clientY, bypassSnap = false) {
    if (!measureMeta) return null;
    const stage = $("cad-zoom-image");
    const proj = stageProjection(stage, modalPanZoom, measureMeta.viewBox);
    if (!proj) return null;
    const rect = stage.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const [sx, sy] = proj.toSvg(px, py);
    if (measureSnapEnabled && !bypassSnap) {
        let best = null;
        let bestScore = Infinity;
        for (const sp of measureSnapPoints) {
            const [spx, spy] = proj.toPx(sp.x, sp.y);
            const distPx = Math.hypot(spx - px, spy - py);
            if (distPx <= 12) {
                const score = distPx + sp.prio * 2.2;
                if (score < bestScore) {
                    bestScore = score;
                    best = sp;
                }
            }
        }
        if (best) return { x: best.x, y: best.y, label: best.label, snapped: best.kind };
        const { stepMm, ax, ay } = measureGridInfo;
        if (stepMm > 0) {
            const gx = ax + Math.round((sx - ax) / stepMm) * stepMm;
            const gy = ay + Math.round((sy - ay) / stepMm) * stepMm;
            const [gpx, gpy] = proj.toPx(gx, gy);
            if (Math.hypot(gpx - px, gpy - py) <= 6) {
                return { x: gx, y: gy, label: "Grid", snapped: "grid" };
            }
        }
    }
    return { x: sx, y: sy, label: "", snapped: "" };
}

function renderMeasureOverlay() {
    const overlay = $("cad-zoom-overlay");
    const readout = $("measure-readout");
    overlay.replaceChildren();
    if (!cadZoom.open || !measureMeta) {
        readout.hidden = true;
        return;
    }
    const proj = stageProjection($("cad-zoom-image"), modalPanZoom, measureMeta.viewBox);
    if (!proj) return;

    const drawPair = (a, b, isActive) => {
        const [x1, y1] = proj.toPx(a.x, a.y);
        const [x2, y2] = proj.toPx(b.x, b.y);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const stroke = isActive ? "#38bdf8" : "#fbbf24";
        const guideColor = isActive ? "rgba(56, 189, 248, 0.45)" : "rgba(251, 191, 36, 0.32)";

        // Orthogonal ΔX / ΔY guide legs
        if (Math.abs(x2 - x1) > 4 && Math.abs(y2 - y1) > 4) {
            overlay.append(
                svgEl("line", { x1, y1, x2, y2: y1, stroke: guideColor, "stroke-width": 1.1, "stroke-dasharray": "4 3" }),
                svgEl("line", { x1: x2, y1, x2, y2, stroke: guideColor, "stroke-width": 1.1, "stroke-dasharray": "4 3" })
            );
        }
        // Main dimension line + endpoints
        overlay.append(
            svgEl("line", { x1, y1, x2, y2, stroke: "#050607", "stroke-width": 3.8, "stroke-linecap": "round", opacity: 0.7 }),
            svgEl("line", { x1, y1, x2, y2, stroke, "stroke-width": 2, "stroke-linecap": "round" }),
            svgEl("circle", { cx: x1, cy: y1, r: 4, fill: stroke, stroke: "#050607", "stroke-width": 1.2 }),
            svgEl("circle", { cx: x2, cy: y2, r: 4, fill: stroke, stroke: "#050607", "stroke-width": 1.2 })
        );
        // Midpoint pill label
        if (dist > 0.001) {
            const label = fmtShortMeasure(dist);
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2 - 12;
            const padW = Math.max(46, label.length * 6.8 + 12);
            overlay.append(
                svgEl("rect", {
                    x: mx - padW / 2, y: my - 9, width: padW, height: 18, rx: 3, ry: 3,
                    fill: "rgba(15, 23, 42, 0.92)", stroke, "stroke-width": 1.1,
                }),
                Object.assign(svgEl("text", {
                    x: mx, y: my, "text-anchor": "middle", "dominant-baseline": "central",
                    fill: "#f8fafc", "font-family": "Segoe UI, Arial, sans-serif", "font-size": 10.5, "font-weight": 600,
                }), { textContent: label })
            );
        }
    };

    for (const item of measurements) drawPair(item.a, item.b, false);
    if (measureStart && measureCursor) {
        drawPair(measureStart, measureCursor, true);
    } else if (measureStart) {
        const [x1, y1] = proj.toPx(measureStart.x, measureStart.y);
        overlay.append(svgEl("circle", { cx: x1, cy: y1, r: 5, fill: "#38bdf8", stroke: "#050607", "stroke-width": 1.4 }));
    }

    // Snap indicator on cursor
    if (measureCursor?.snapped) {
        const [cx, cy] = proj.toPx(measureCursor.x, measureCursor.y);
        const isStrong = measureCursor.snapped !== "grid";
        const col = isStrong ? "#fbbf24" : "#38bdf8";
        if (isStrong) {
            overlay.append(svgEl("polygon", {
                points: `${cx},${cy - 7} ${cx + 7},${cy} ${cx},${cy + 7} ${cx - 7},${cy}`,
                fill: "rgba(251, 191, 36, 0.22)", stroke: col, "stroke-width": 1.6,
            }));
        } else {
            overlay.append(
                svgEl("line", { x1: cx - 6, y1: cy, x2: cx + 6, y2: cy, stroke: col, "stroke-width": 1.3 }),
                svgEl("line", { x1: cx, y1: cy - 6, x2: cx, y2: cy + 6, stroke: col, "stroke-width": 1.3 })
            );
        }
    }

    // Update live top-left readout
    const activePair = (measureStart && measureCursor)
        ? { a: measureStart, b: measureCursor }
        : (measurements.length ? measurements[measurements.length - 1] : null);
    if (activePair) {
        const dx = Math.abs(activePair.b.x - activePair.a.x);
        const dy = Math.abs(activePair.b.y - activePair.a.y);
        const dist = Math.hypot(dx, dy);
        const ang = (Math.atan2(-(activePair.b.y - activePair.a.y), activePair.b.x - activePair.a.x) * 180) / Math.PI;
        readout.replaceChildren(
            make("strong", `D: ${fmtMeasure(dist)}`),
            make("small", `ΔX: ${fmtShortMeasure(dx)} · ΔY: ${fmtShortMeasure(dy)} · ${ang.toFixed(1)}°`),
            make("small", [activePair.a.label || "Point", activePair.b.label || "Point"].join(" → "))
        );
        readout.hidden = false;
    } else if (measureCursor?.label) {
        readout.replaceChildren(make("small", `Snap: ${measureCursor.label}`));
        readout.hidden = false;
    } else {
        readout.hidden = true;
    }
}

const modalPanZoom = attachPanZoom($("cad-zoom-image"), {
    maxScale: 20,
    panButtons: [1, 2],
    onChange: scale => {
        $("zoom-reset").textContent = `${Math.round(scale * 100)}%`;
        updateModalGrid();
        renderMeasureOverlay();
    },
    onClick: event => {
        if (event.button !== 0 || !measureMeta) return;
        const pt = snapMeasurePoint(event.clientX, event.clientY, event.shiftKey);
        if (!pt) return;
        if (!measureStart) {
            measureStart = pt;
        } else {
            if (Math.hypot(pt.x - measureStart.x, pt.y - measureStart.y) > 0.005) {
                measurements.push({ a: measureStart, b: pt });
            }
            measureStart = null;
        }
        renderMeasureOverlay();
    },
});

$("cad-zoom-image").addEventListener("pointermove", event => {
    if (!cadZoom.open || !measureMeta || modalPanZoom.isDragging()) return;
    const pt = snapMeasurePoint(event.clientX, event.clientY, event.shiftKey);
    measureCursor = pt;
    if (pt) {
        $("measure-coords").textContent = `X: ${pt.x.toFixed(3)} mm · Y: ${(-pt.y).toFixed(3)} mm`;
    }
    renderMeasureOverlay();
});
$("cad-zoom-image").addEventListener("pointerleave", () => {
    measureCursor = null;
    renderMeasureOverlay();
});
$("cad-zoom-image").addEventListener("contextmenu", event => {
    event.preventDefault();
    if (measureStart) {
        measureStart = null;
        renderMeasureOverlay();
    }
});

function openFootprintMeasure() {
    const fpImg = $("cad-footprint").querySelector("img");
    if (!fpImg || !cadFootprintPads || !active) return;
    measureMeta = cadFootprintPads;
    measureSnapPoints = buildMeasureSnapPoints(measureMeta);
    measureStart = null;
    measureCursor = null;
    measurements = [];
    const code = active.part.code;
    const pitch = measureMeta.metrics?.pitch;
    const span = measureMeta.metrics?.span;
    const extra = pitch ? ` · Pitch ${formatGridVal(pitch)} mm` : (span ? ` · Span ${formatGridVal(span)} mm` : "");
    $("cad-zoom-title").textContent = `${code} · Footprint Measure${extra}`;
    const preview = $("cad-zoom-image");
    const clone = fpImg.cloneNode();
    clone.removeAttribute("style");
    preview.replaceChildren(clone);
    cadZoom.showModal();
    modalPanZoom.reset();
    updateModalGrid();
    renderMeasureOverlay();
}

$("cad-measure-btn").onclick = () => openFootprintMeasure();
$("measure-snap-toggle").onclick = () => {
    measureSnapEnabled = !measureSnapEnabled;
    $("measure-snap-toggle").setAttribute("aria-pressed", String(measureSnapEnabled));
    $("measure-snap-toggle").textContent = measureSnapEnabled ? "Snap: On" : "Snap: Off";
    renderMeasureOverlay();
};
$("measure-unit-toggle").onclick = () => {
    measureUnitIndex = (measureUnitIndex + 1) % measureUnitModes.length;
    const labels = { both: "mm / mil", mm: "mm", mil: "mil" };
    $("measure-unit-toggle").textContent = labels[measureUnitModes[measureUnitIndex]];
    renderMeasureOverlay();
};
$("measure-clear").onclick = () => {
    measureStart = null;
    measurements = [];
    renderMeasureOverlay();
};
$("zoom-in").onclick = () => modalPanZoom.zoomAt(1.35);
$("zoom-out").onclick = () => modalPanZoom.zoomAt(1 / 1.35);
$("zoom-reset").onclick = () => modalPanZoom.reset();
cadZoom.addEventListener("cancel", event => {
    if (measureStart) {
        event.preventDefault();
        measureStart = null;
        renderMeasureOverlay();
    }
});
cadZoom.addEventListener("keydown", event => {
    if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        measureStart = null;
        measurements = [];
        renderMeasureOverlay();
    }
});
cadZoom.addEventListener("close", () => {
    measureMeta = null;
    measureSnapPoints = [];
    measureStart = null;
    measureCursor = null;
    measurements = [];
    modalPanZoom.reset();
    renderMeasureOverlay();
});

function setDrawing(id, source, label, placeholder = "Drawing unavailable") {
    const el = $(id);
    const panZoom = id === "cad-footprint" ? fpPanZoom : symPanZoom;
    if (!source?.startsWith?.("data:image/svg+xml;base64,")) {
        el.textContent = placeholder;
        el.classList.add("is-disabled");
        panZoom.reset();
        return;
    }
    const image = make("img");
    image.alt = label;
    image.src = source;
    el.replaceChildren(image);
    el.classList.remove("is-disabled");
    image.onerror = () => {
        if (el.contains(image)) setDrawing(id, null, label);
    };
    panZoom.reset();
}

function showCad(selected) {
    const { code } = selected.part;
    cancelModel3dPrefetch();
    const installed = code in library;
    const key = model3dKey(code, installed);
    const cached = model3dCache.get(key);
    const readyNow = Boolean(cached && viewerModuleReady && (!cached.models?.some(m => m.format === "step") || cached._stepMeshes));
    if (readyNow) {
        model3dState = cached?.models?.length ? "ready" : "unavailable";
    } else {
        model3dState = "loading";
    }
    setCadMode(false);
    cadSymbolPins = [];
    cadFootprintPads = null;
    hoveredPinNum = lockedPinNum = null;
    closePinList();
    $("cad-pins-btn").hidden = true;
    renderPinCrossProbe();
    cadPanel.hidden = false;
    cadSplitter.hidden = false;
    updateCadSplitter();
    setDrawing("cad-symbol", null, "", "Loading…");
    setDrawing("cad-footprint", null, "", "Loading…");
    rpc("photos", { code, kind: "cad" }).then(data => {
        if (active !== selected || cadPanel.hidden) return;
        cadSymbols = Array.isArray(data.symbols) && data.symbols.length ? data.symbols : (data.symbol ? [data.symbol] : []);
        cadSymbolPins = Array.isArray(data.symbolPins) ? data.symbolPins : [];
        cadFootprintPads = data.footprintPads || null;
        cadSymbolIndex = 0;
        renderCadSymbol(code);
        setDrawing("cad-footprint", data.footprint, `${code} · Footprint`);
        populatePinList();
        renderPinCrossProbe();
        if (data.designator) selected.setDefaultDesignator?.(data.designator);
        scheduleModel3dPrefetch(selected);
    }).catch(() => {
        if (active !== selected || cadPanel.hidden) return;
        setDrawing("cad-symbol", null, "", "Symbol unavailable");
        setDrawing("cad-footprint", null, "", "Footprint unavailable");
        scheduleModel3dPrefetch(selected);
    });
}

let cadModelLoad, cadViewer, leaving3d = false;
let model3dState = "loading"; // "loading" | "ready" | "unavailable" | "error"
const model3dCache = new Map();
const model3dInFlight = new Map();
let viewerModulePromise = null;
let viewerModuleReady = false;
let prefetchTimer = 0;
let stepPreloadAbort = null;
let stepPreloadKey = null;

function sync3dViewButton() {
    const btn = $("cad-view-3d");
    const showModel = !$("cad-model").hidden;
    btn.setAttribute("aria-pressed", String(showModel));
    btn.classList.remove("is-unavailable");
    if (showModel) {
        btn.disabled = false;
        btn.textContent = "2D(2)";
        btn.title = "Switch to 2D footprint (shortcut: 2)";
        return;
    }
    const label = document.createTextNode("3D(3)");
    if (model3dState === "ready") {
        const check = make("span", "✓", "cad-3d-ready-check");
        check.setAttribute("aria-hidden", "true");
        btn.replaceChildren(label, check);
        btn.disabled = false;
        btn.title = "3D model ready — switch to 3D view (shortcut: 3)";
    } else if (model3dState === "unavailable") {
        const mark = make("span", "—", "cad-3d-unavail-mark");
        mark.setAttribute("aria-hidden", "true");
        btn.replaceChildren(label, mark);
        btn.disabled = true;
        btn.classList.add("is-unavailable");
        btn.title = "No 3D model available for this part";
    } else if (model3dState === "error") {
        const mark = make("span", "!", "cad-3d-unavail-mark");
        mark.setAttribute("aria-hidden", "true");
        btn.replaceChildren(label, mark);
        btn.disabled = true;
        btn.classList.add("is-unavailable");
        btn.title = "Could not load 3D model";
    } else {
        const spinner = make("span", "", "cad-3d-spinner");
        spinner.setAttribute("aria-hidden", "true");
        btn.replaceChildren(label, spinner);
        btn.disabled = true;
        btn.title = "Loading 3D model in background…";
    }
}

function setModel3dState(state, forSelected) {
    if (forSelected && active !== forSelected) return;
    model3dState = state;
    sync3dViewButton();
}

function model3dKey(code, installed) {
    return `${code}:${installed ? 1 : 0}`;
}

function getViewerModule() {
    if (!viewerModulePromise) {
        viewerModulePromise = import("./preview3d/viewer.js?v=pcb-27").then(mod => {
            viewerModuleReady = true;
            return mod;
        }).catch(err => {
            viewerModulePromise = null;
            throw err;
        });
    }
    return viewerModulePromise;
}

function cacheModel3d(key, payload) {
    if (model3dCache.has(key)) model3dCache.delete(key);
    model3dCache.set(key, payload);
    if (model3dCache.size > 16) model3dCache.delete(model3dCache.keys().next().value);
}

function invalidateModel3d(code) {
    for (const key of [...model3dCache.keys()]) {
        if (key.startsWith(`${code}:`)) model3dCache.delete(key);
    }
}

function ensureModel3d(code, installed) {
    const key = model3dKey(code, installed);
    if (model3dCache.has(key)) {
        const hit = model3dCache.get(key);
        cacheModel3d(key, hit);
        return Promise.resolve(hit);
    }
    if (model3dInFlight.has(key)) return model3dInFlight.get(key);
    const pending = rpc("model3d", { code, installed }).then(payload => {
        cacheModel3d(key, payload);
        return payload;
    }).finally(() => {
        model3dInFlight.delete(key);
    });
    model3dInFlight.set(key, pending);
    return pending;
}

function cancelModel3dPrefetch() {
    if (prefetchTimer) {
        clearTimeout(prefetchTimer);
        prefetchTimer = 0;
    }
    if (stepPreloadAbort) {
        stepPreloadAbort.abort();
        stepPreloadAbort = null;
        stepPreloadKey = null;
    }
}

function scheduleModel3dPrefetch(selected) {
    cancelModel3dPrefetch();
    const run = async () => {
        if (active !== selected || cadPanel.hidden || !$("cad-model").hidden) return;
        const code = selected.part.code;
        const installed = code in library;
        const key = model3dKey(code, installed);
        try {
            const [viewerMod, payload] = await Promise.all([
                getViewerModule(),
                ensureModel3d(code, installed),
            ]);
            if (active !== selected || cadPanel.hidden || !$("cad-model").hidden) return;
            if (!payload?.models?.length) {
                setModel3dState("unavailable", selected);
                return;
            }
            if (payload.models.some(m => m.format === "step") && !payload._stepMeshes) {
                const abort = new AbortController();
                stepPreloadAbort = abort;
                stepPreloadKey = key;
                await viewerMod.preloadSteps?.(payload, abort.signal);
                if (stepPreloadAbort === abort) {
                    stepPreloadAbort = null;
                    stepPreloadKey = null;
                }
            }
            setModel3dState("ready", selected);
        } catch {
            if (active === selected && !stepPreloadAbort?.signal?.aborted) {
                setModel3dState("error", selected);
            }
        }
    };
    const code = selected.part.code;
    const key = model3dKey(code, code in library);
    if (model3dCache.has(key) && viewerModuleReady) {
        run();
        return;
    }
    prefetchTimer = setTimeout(() => {
        prefetchTimer = 0;
        run();
    }, 80);
}
const compOpacityLevels = [
    { value: 1.0, label: "Comp.(C) 100%" },
    { value: 0.45, label: "Comp.(C) 45%" },
    { value: 0.0, label: "Comp.(C) 0%" },
];
const compOpacityKey = "workbench.compOpacityLevel";
let compOpacityIndex = (() => {
    try {
        const saved = Number(localStorage.getItem(compOpacityKey));
        return Number.isInteger(saved) && saved >= 0 && saved < compOpacityLevels.length ? saved : 0;
    } catch {
        return 0;
    }
})();
const pcbOpacityLevels = [
    { value: 1.0, label: "PCB(P) 100%" },
    { value: 0.45, label: "PCB(P) 45%" },
    { value: 0.0, label: "PCB(P) 0%" },
];
const pcbOpacityKey = "workbench.pcbOpacityLevel";
let pcbOpacityIndex = (() => {
    try {
        const saved = Number(localStorage.getItem(pcbOpacityKey));
        return Number.isInteger(saved) && saved >= 0 && saved < pcbOpacityLevels.length ? saved : 0;
    } catch {
        return 0;
    }
})();

function sync3dControlButtons() {
    const in3d = !$("cad-model").hidden && Boolean(cadViewer);
    const pcbBtn = $("cad-pcb-opacity");
    if (pcbBtn) {
        const level = pcbOpacityLevels[pcbOpacityIndex];
        pcbBtn.textContent = level.label;
        pcbBtn.setAttribute("aria-pressed", String(pcbOpacityIndex > 0));
        pcbBtn.hidden = !in3d || !cadViewer?.hasFootprint;
    }
    const compBtn = $("cad-comp-toggle");
    if (compBtn) {
        const level = compOpacityLevels[compOpacityIndex];
        compBtn.textContent = level.label;
        compBtn.setAttribute("aria-pressed", String(compOpacityIndex > 0));
        compBtn.hidden = !in3d;
    }
}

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
    $("cad-footprint").hidden = showModel;
    $("cad-model").hidden = !showModel;
    sync3dViewButton();
    sync2dZoomChrome();
    sync3dControlButtons();
    renderPinCrossProbe();
    const code = active?.part.code || "";
    $("cad-code").textContent = code ? code + (showModel && code in library ? " · Workbench PcbLib" : " · EasyEDA") : "";
}

function stopCadModel() {
    leaving3d = false;
    cadModelLoad?.abort();
    cadViewer?.dispose?.();
    cadModelLoad = cadViewer = null;
    sync3dControlButtons();
}

async function switchTo2D(animate = true) {
    if ($("cad-model").hidden || leaving3d) return;
    const viewer = cadViewer;
    if (animate && viewer?.animateToTop) {
        leaving3d = true;
        try {
            await viewer.animateToTop(260);
        } finally {
            leaving3d = false;
        }
        if (cadViewer !== viewer) return;
    }
    stopCadModel();
    setCadMode(false);
}

$("cad-comp-toggle").onclick = () => {
    compOpacityIndex = (compOpacityIndex + 1) % compOpacityLevels.length;
    try { localStorage.setItem(compOpacityKey, String(compOpacityIndex)); } catch {}
    cadViewer?.setComponentOpacity?.(compOpacityLevels[compOpacityIndex].value);
    sync3dControlButtons();
};

$("cad-pcb-opacity").onclick = () => {
    pcbOpacityIndex = (pcbOpacityIndex + 1) % pcbOpacityLevels.length;
    try { localStorage.setItem(pcbOpacityKey, String(pcbOpacityIndex)); } catch {}
    cadViewer?.setBoardOpacity?.(pcbOpacityLevels[pcbOpacityIndex].value);
    sync3dControlButtons();
};

$("cad-view-3d").onclick = async () => {
    const selected = active;
    if (!selected) return;
    if (!$("cad-model").hidden) {
        await switchTo2D(true);
        return;
    }
    if (model3dState !== "ready") return;
    const code = selected.part.code;
    const installed = code in library;
    const key = model3dKey(code, installed);
    const cached = model3dCache.get(key);
    if (!cached?.models?.length) return;
    setCadMode(true);
    const load = new AbortController();
    cadModelLoad = load;
    const status = $("cad-model-status");
    status.textContent = "";
    try {
        const viewerMod = await getViewerModule();
        if (load.signal.aborted) return;
        const activePin = hoveredPinNum ?? lockedPinNum;
        const activeLocked = hoveredPinNum === null && lockedPinNum !== null;
        const viewer = await viewerMod.showModel($("cad-viewport"), cached, load.signal, {
            boardOpacity: pcbOpacityLevels[pcbOpacityIndex].value,
            componentOpacity: compOpacityLevels[compOpacityIndex].value,
            animateFromTop: true,
            highlightedPin: activePin,
            highlightedLocked: activeLocked,
            onPadHover: num => {
                if (num !== hoveredPinNum) {
                    hoveredPinNum = num;
                    renderPinCrossProbe();
                }
            },
            onPadClick: num => {
                lockedPinNum = num ? (lockedPinNum === num ? null : num) : null;
                if (lockedPinNum && active && cadSymbols.length > 1) {
                    const info = lookupPinInfo(lockedPinNum);
                    if (info && info.partIdx !== cadSymbolIndex) {
                        cadSymbolIndex = info.partIdx;
                        renderCadSymbol(active.part.code);
                        return;
                    }
                }
                renderPinCrossProbe();
            },
        });
        if (load.signal.aborted) {
            viewer.dispose();
            return;
        }
        cadViewer = viewer;
        sync3dControlButtons();
        renderPinCrossProbe();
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
        position.textContent = `${index + 1} / ${urls.length}`;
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
        const customDesignator = active?.part.code === part.code ? (active.customDesignator || "") : "";
        const response = await rpc(action, { code: part.code, placeAfterAdd, reimport, designator: customDesignator }, progress => setStatus(progress));
        if (action === "add") {
            invalidateModel3d(part.code);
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
                model3dState = "loading";
                setCadMode(false);
                scheduleModel3dPrefetch(active);
                active.refreshOverview?.();
                renderPartActions(detail.querySelector(".part-actions"), part);
            }
        } else if (action === "remove") {
            invalidateModel3d(part.code);
            delete library[part.code];
            const mark = result.querySelector(`[data-code="${part.code}"] .library-mark`);
            if (mark) mark.textContent = "";
            if (onlyInstalled) {
                await search(page);
            } else if (active?.part.code === part.code) {
                stopCadModel();
                model3dState = "loading";
                setCadMode(false);
                scheduleModel3dPrefetch(active);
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
        button.classList.toggle("applied", count > 0);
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
        const suggestions = await rpc("keys", {
            family,
            subgroup,
            inStockOnly: $("in-stock-only").checked,
            recommended: true,
        });
        if (id !== recommendationsId) return;
        recommendations = suggestions.filter(pair => Array.isArray(pair) && pair.length === 2);
        for (const [key, label] of recommendations) labels[key] = label;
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
    clearTimeout(countTimer);
    ++countId;
    quickFacet = preset?.key || null;
    edit = Object.fromEntries(Object.entries(criteria.selected || {}).map(([key, values]) => [key, [...values]]));
    $("filter-title").textContent = preset?.label || "All Filters";
    $("facet-key").hidden = Boolean(preset);
    $("facet-key").replaceChildren();
    $("facet-query").value = "";
    $("facet-options").replaceChildren();
    $("facet-page").textContent = "Loading…";
    $("facet-prev").disabled = $("facet-next").disabled = true;
    $("apply-filter").textContent = "Apply";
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

function queueFilterCount() {
    clearTimeout(countTimer);
    const id = ++countId;
    $("apply-filter").textContent = "Apply (…)";
    countTimer = setTimeout(async () => {
        try {
            const res = await rpc("count", { ...filters(true), selected: edit });
            if (id !== countId || !dialog.open) return;
            $("apply-filter").textContent = `Apply (${format.format(res.total)})`;
        } catch {
            if (id === countId && dialog.open) $("apply-filter").textContent = "Apply";
        }
    }, 180);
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
                queueFilterCount();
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
    $("library-filters").hidden = mode !== "installed";
    search();
}

$("lib-family").onchange = () => {
    renderLibrarySubgroups("");
    search(0);
};
$("lib-subgroup").onchange = () => search(0);
$("lib-sort").onchange = () => search(0);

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
    loadRecommendations();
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
    queueFilterCount();
};
$("apply-filter").onclick = () => {
    clearTimeout(countTimer);
    ++countId;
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

const rulesDialog = $("rules-dialog");
const rulesLayers = $("rules-layers");
const rulesPrecision = $("rules-precision");
const rulesOuterCopper = $("rules-outer-copper");
const rulesInnerCopper = $("rules-inner-copper");
const rulesInnerCopperWrap = $("rules-inner-copper-wrap");
const rulesMaskColor = $("rules-mask-color");
const rulesEdgeType = $("rules-edge-type");
let rulesState = null;
let rulesOverrides = {};
let rulesExportFolder = "";
let rulesLoadSeq = 0;
let rulesBusy = false;
let rulesSyncTimer = null;

const RULES_SCHEMA = {
    electrical: [
        { section: "Clearance Constraints (Different Nets)" },
        { key: "outerClearanceMm", label: "Outer Layer Clearance (Base)", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "innerClearanceMm", label: "Inner Layer Clearance (4L+)", type: "number", step: 0.01, min: 0.05, max: 5, multiOnly: true },
        { key: "smdPadClearanceMm", label: "SMD Pad to SMD Pad", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "thPadClearanceMm", label: "TH Pad to Copper / Track", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "viaClearanceMm", label: "Via to Copper / Track", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "copperClearanceMm", label: "Polygon / Copper Pour Clearance", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "holeClearanceMm", label: "Drill Hole to Copper (NPTH/Via Hole)", type: "number", step: 0.01, min: 0.05, max: 5 },
        { section: "Electrical Flags" },
        { key: "ignorePadToPadInFootprint", label: "Ignore Pad-to-Pad clearances within a footprint", type: "bool" },
        { key: "allowShortCircuit", label: "Allow Short-Circuit (not recommended)", type: "bool" },
    ],
    routing: [
        { section: "Track Width (Signal)" },
        { key: "outerMinWidthMm", label: "Outer Layer Min Width", type: "number", step: 0.01, min: 0.05, max: 25 },
        { key: "outerPrefWidthMm", label: "Outer Layer Preferred Width", type: "number", step: 0.01, min: 0.05, max: 25 },
        { key: "outerMaxWidthMm", label: "Max Track Width", type: "number", step: 0.5, min: 0.1, max: 100 },
        { key: "innerMinWidthMm", label: "Inner Layer Min Width (4L+)", type: "number", step: 0.01, min: 0.05, max: 25, multiOnly: true },
        { key: "innerPrefWidthMm", label: "Inner Layer Preferred Width (4L+)", type: "number", step: 0.01, min: 0.05, max: 25, multiOnly: true },
        { section: "Power Net Class Width — InNetClass('Power')" },
        { key: "includePowerWidthRule", label: "Include dedicated Width_Power rule", type: "bool" },
        { key: "powerMinWidthMm", label: "Power Min Width", type: "number", step: 0.05, min: 0.1, max: 25, dependsOn: "includePowerWidthRule" },
        { key: "powerPrefWidthMm", label: "Power Preferred Width", type: "number", step: 0.05, min: 0.1, max: 25, dependsOn: "includePowerWidthRule" },
        { key: "powerMaxWidthMm", label: "Power Max Width", type: "number", step: 0.5, min: 0.2, max: 100, dependsOn: "includePowerWidthRule" },
        { section: "Routing Via Style" },
        { key: "minViaHoleMm", label: "Min Via Hole Size", type: "number", step: 0.05, min: 0.1, max: 6 },
        { key: "minViaDiaMm", label: "Min Via Diameter", type: "number", step: 0.05, min: 0.2, max: 10 },
        { key: "prefViaHoleMm", label: "Preferred Via Hole Size", type: "number", step: 0.05, min: 0.1, max: 6 },
        { key: "prefViaDiaMm", label: "Preferred Via Diameter", type: "number", step: 0.05, min: 0.2, max: 10 },
        { section: "Differential Pairs & Routing Style" },
        { key: "diffMinGapMm", label: "Diff Pair Min Gap", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "diffPrefGapMm", label: "Diff Pair Preferred Gap", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "diffMaxGapMm", label: "Diff Pair Max Gap", type: "number", step: 0.05, min: 0.05, max: 10 },
        { key: "cornerStyle", label: "Routing Corner Style", type: "select", options: ["45-Degree", "90-Degree", "Rounded"] },
        { key: "topology", label: "Routing Topology", type: "select", options: ["Shortest", "Horizontal", "Vertical", "DaisyChainSimple", "DaisyChainMidDriven", "Starburst"] },
        { key: "includeFanoutRules", label: "Include Fanout Control rules (BGA / LCC / SOIC / Small / Default)", type: "bool" },
    ],
    plane: [
        { section: "Power Plane & Polygon Connect" },
        { key: "planeClearanceViaMm", label: "Power Plane Clearance (Via)", type: "number", step: 0.05, min: 0.05, max: 5 },
        { key: "planeClearancePthMm", label: "Power Plane Clearance (PTH Pad)", type: "number", step: 0.05, min: 0.05, max: 5 },
        { key: "padConnectStyle", label: "Pad Connect Style", type: "select", options: ["Relief", "Direct"] },
        { key: "reliefWidthMm", label: "Thermal Relief Conductor Width", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "reliefAirgapMm", label: "Thermal Relief Air Gap", type: "number", step: 0.01, min: 0.05, max: 5 },
        { key: "reliefEntries", label: "Thermal Relief Entries", type: "select", options: ["4", "2"] },
        { key: "reliefAngle", label: "Polygon Relief Angle", type: "select", options: ["90 Angle", "45 Angle"] },
        { key: "directConnectVias", label: "Direct Connect for Vias (Plane & Polygon)", type: "bool" },
        { key: "includePowerPadDirect", label: "Include Direct Connect rules for InPadClass('PowerPads')", type: "bool" },
        { section: "Solder Mask & Paste Mask" },
        { key: "maskExpansionMm", label: "Solder Mask Expansion (0 = LDI 1:1)", type: "number", step: 0.01, min: 0, max: 0.5 },
        { key: "pasteExpansionMm", label: "Paste Mask Expansion", type: "number", step: 0.01, min: -0.25, max: 0.25 },
        { key: "maskSliverMm", label: "Min Solder Mask Sliver (Bridge)", type: "number", step: 0.01, min: 0, max: 1 },
    ],
    mfg: [
        { section: "Drilling & Annular Ring" },
        { key: "minHoleMm", label: "Min Drill Hole Size", type: "number", step: 0.05, min: 0.1, max: 6 },
        { key: "maxHoleMm", label: "Max Drill Hole Size", type: "number", step: 0.1, min: 0.5, max: 20 },
        { key: "viaAnnularRingMm", label: "Min Annular Ring — Via (IsVia)", type: "number", step: 0.005, min: 0.03, max: 2 },
        { key: "pthAnnularRingMm", label: "Min Annular Ring — PTH Pad", type: "number", step: 0.01, min: 0.05, max: 2 },
        { key: "viaHoleToHoleMm", label: "Hole-to-Hole Clearance — Via", type: "number", step: 0.05, min: 0.1, max: 5 },
        { key: "padHoleToHoleMm", label: "Hole-to-Hole Clearance — Pad", type: "number", step: 0.05, min: 0.1, max: 5 },
        { section: "Silkscreen & Board Outline" },
        { key: "silkToMaskMm", label: "Silkscreen to Solder Mask / Pad", type: "number", step: 0.01, min: 0, max: 2 },
        { key: "silkToSilkMm", label: "Silkscreen to Silkscreen", type: "number", step: 0.01, min: 0, max: 2 },
        { key: "boardOutlineMm", label: "Board Outline Clearance", type: "number", step: 0.05, min: 0.1, max: 5 },
        { section: "Placement & Testpoint" },
        { key: "componentClearanceMm", label: "Component Clearance", type: "number", step: 0.05, min: 0, max: 5 },
        { key: "maxHeightMm", label: "Max Component Height", type: "number", step: 1, min: 1, max: 200 },
        { key: "includeTestpointRules", label: "Include Fabrication & Assembly Testpoint rules", type: "bool" },
        { key: "testpointMinSizeMm", label: "Testpoint Min Pad Size", type: "number", step: 0.1, min: 0.3, max: 5, dependsOn: "includeTestpointRules" },
        { key: "testpointPrefSizeMm", label: "Testpoint Preferred Pad Size", type: "number", step: 0.1, min: 0.4, max: 5, dependsOn: "includeTestpointRules" },
    ],
};

function fmtMilInline(mm) {
    const num = Number(mm);
    if (!Number.isFinite(num)) return "";
    return `mm (${(num / 0.0254).toFixed(2)} mil)`;
}

async function callRules(rulesAction, payload = {}) {
    try {
        return await rpc("rules", { rulesAction, ...payload });
    } catch (error) {
        if (/Unknown panel action/i.test(error?.message || "")) {
            return await rpc("settings", { rulesAction, ...payload });
        }
        throw error;
    }
}

function rulesStatus(text, isError = false) {
    const el = $("rules-status");
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle("error", isError);
}

function currentRulesOptions() {
    return {
        layers: Number(rulesLayers.value),
        precision: rulesPrecision.value,
        outerCopper: rulesOuterCopper.value,
        innerCopper: rulesInnerCopper.value,
        maskColor: rulesMaskColor.value,
        edgeType: rulesEdgeType.value,
    };
}

function syncRulesControlVisibility() {
    const layers = Number(rulesLayers.value);
    rulesInnerCopperWrap.hidden = layers < 4;
    for (const opt of rulesOuterCopper.options) {
        const oz = opt.value;
        const allowed = oz === "1" || (oz === "2" && layers >= 2) || (layers === 2);
        opt.hidden = !allowed;
        opt.disabled = !allowed;
    }
    if (rulesOuterCopper.selectedOptions[0]?.disabled) rulesOuterCopper.value = "1";
    const finePitchOpt = rulesPrecision.querySelector('option[value="precision"]');
    if (finePitchOpt) {
        finePitchOpt.disabled = layers === 1;
        if (layers === 1 && rulesPrecision.value === "precision") rulesPrecision.value = "standard";
    }
}

function renderClearanceMatrix(vals) {
    const cols = ["Track", "SMD Pad", "TH Pad", "Via", "Copper", "Text", "Hole"];
    const base = Number(vals.outerClearanceMm) || 0.1;
    const smd = Math.max(base, Number(vals.smdPadClearanceMm) || base);
    const th = Math.max(base, Number(vals.thPadClearanceMm) || base);
    const via = Math.max(base, Number(vals.viaClearanceMm) || base);
    const cop = Math.max(base, Number(vals.copperClearanceMm) || base);
    const hole = Math.max(base, Number(vals.holeClearanceMm) || base);

    function cellVal(r, c) {
        if (r === 6 || c === 6) return hole;
        let v = base;
        if (r === 1 && c === 1) v = Math.max(v, smd);
        if (r === 2 || c === 2) v = Math.max(v, th);
        if (r === 3 || c === 3) v = Math.max(v, via);
        if (r === 4 || c === 4) v = Math.max(v, cop);
        return v;
    }

    const table = document.createElement("table");
    table.className = "rules-matrix";
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    htr.appendChild(document.createElement("th"));
    for (const col of cols.slice(0, 6)) {
        const thEl = document.createElement("th");
        thEl.textContent = col;
        htr.appendChild(thEl);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (let r = 0; r < cols.length; r++) {
        const tr = document.createElement("tr");
        const rh = document.createElement("th");
        rh.className = "row-head";
        rh.textContent = cols[r];
        tr.appendChild(rh);
        for (let c = 0; c < 6; c++) {
            const td = document.createElement("td");
            if (r < 6 && c > r) {
                td.className = "empty";
            } else {
                const v = cellVal(r, c);
                td.textContent = Number(v.toFixed(3)).toString();
                if (v > base + 1e-6) td.className = "hi";
            }
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    $("rules-clearance-matrix").replaceChildren(table);
}

function updateRulesLiveHighlights() {
    if (!rulesState) return;
    const vals = { ...rulesState.values, ...rulesOverrides };
    const defaults = rulesState.defaults || {};
    const limits = rulesState.limits || {};
    const layers = Number(rulesLayers.value);
    let warnCount = 0;
    for (const input of $("rules-editor").querySelectorAll("[data-rule-key]")) {
        const key = input.dataset.ruleKey;
        if (input.type === "number") {
            const v = Number(input.value);
            const unitEl = input.nextElementSibling;
            if (unitEl) unitEl.textContent = fmtMilInline(v);
            const hardMin = limits[key];
            const isWarn = Number.isFinite(hardMin) && Number.isFinite(v) && v + 1e-6 < hardMin;
            const isEdited = Number.isFinite(v) && Math.abs(v - Number(defaults[key])) > 1e-6;
            input.classList.toggle("is-warn", isWarn);
            input.classList.toggle("is-edited", !isWarn && isEdited);
            input.title = isWarn ? `Below JLCPCB minimum (${hardMin} mm)` : (Number.isFinite(hardMin) ? `JLCPCB min: ${hardMin} mm` : "");
            if (isWarn) warnCount++;
        }
        const dep = input.dataset.dependsOn;
        if (dep) input.disabled = !vals[dep];
    }
    if (Number(vals.minViaDiaMm) - Number(vals.minViaHoleMm) + 1e-6 < 0.10) warnCount++;
    const badge = $("rules-warn-badge");
    if (warnCount > 0) {
        badge.textContent = `⚠ ${warnCount} below JLCPCB min`;
        badge.hidden = false;
    } else {
        badge.hidden = true;
    }
    $("rules-reset").disabled = Object.keys(rulesOverrides).length === 0;
    renderClearanceMatrix(vals);
}

function scheduleRulesBackendSync() {
    clearTimeout(rulesSyncTimer);
    rulesSyncTimer = setTimeout(() => refreshRulesPreview(false), 180);
}

function renderRulesEditor(data, rebuildFields = true) {
    rulesState = data;
    $("rules-filename").textContent = data.filename || "JLCPCB.RUL";
    $("rules-count").textContent = `${data.ruleCount || 0} Altium rules`;
    const layers = Number(rulesLayers.value);
    const vals = data.values || {};
    const limits = data.limits || {};

    if (rebuildFields) {
        for (const [tabName, items] of Object.entries(RULES_SCHEMA)) {
            const host = $(`rules-fields-${tabName}`);
            const frag = document.createDocumentFragment();
            for (const item of items) {
                if (item.multiOnly && layers < 4) continue;
                if (item.section) {
                    const heading = document.createElement("div");
                    heading.className = "rules-section-title";
                    heading.textContent = item.section;
                    frag.appendChild(heading);
                    continue;
                }
                if (item.type === "bool") {
                    const row = document.createElement("label");
                    row.className = "rules-check-row";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.dataset.ruleKey = item.key;
                    cb.checked = Boolean(vals[item.key]);
                    cb.addEventListener("change", () => {
                        rulesOverrides[item.key] = cb.checked;
                        updateRulesLiveHighlights();
                        scheduleRulesBackendSync();
                    });
                    const txt = document.createElement("span");
                    txt.textContent = item.label;
                    row.append(cb, txt);
                    frag.appendChild(row);
                    continue;
                }
                const row = document.createElement("div");
                row.className = "rules-field-row";
                const labelWrap = document.createElement("div");
                labelWrap.className = "rules-field-label";
                const nameSpan = document.createElement("span");
                nameSpan.textContent = item.label;
                labelWrap.appendChild(nameSpan);
                if (Number.isFinite(limits[item.key])) {
                    const minHint = document.createElement("small");
                    minHint.className = "rules-field-min";
                    minHint.textContent = `min ${limits[item.key]} mm`;
                    labelWrap.appendChild(minHint);
                }

                const ctrl = document.createElement("div");
                ctrl.className = "rules-field-control";
                if (item.type === "select") {
                    const sel = document.createElement("select");
                    sel.className = "rules-select-input";
                    sel.dataset.ruleKey = item.key;
                    sel.setAttribute("aria-label", item.label);
                    for (const optVal of item.options) {
                        const o = document.createElement("option");
                        o.value = optVal;
                        o.textContent = optVal;
                        sel.appendChild(o);
                    }
                    sel.value = String(vals[item.key] ?? item.options[0]);
                    sel.addEventListener("change", () => {
                        rulesOverrides[item.key] = sel.value;
                        updateRulesLiveHighlights();
                        scheduleRulesBackendSync();
                    });
                    ctrl.appendChild(sel);
                } else {
                    const inp = document.createElement("input");
                    inp.type = "number";
                    inp.className = "rules-num-input";
                    inp.dataset.ruleKey = item.key;
                    if (item.dependsOn) inp.dataset.dependsOn = item.dependsOn;
                    inp.step = String(item.step);
                    inp.min = String(item.min);
                    inp.max = String(item.max);
                    inp.value = String(vals[item.key] ?? "");
                    inp.setAttribute("aria-label", item.label);
                    inp.addEventListener("input", () => {
                        const num = Number(inp.value);
                        if (Number.isFinite(num)) {
                            rulesOverrides[item.key] = num;
                            updateRulesLiveHighlights();
                            scheduleRulesBackendSync();
                        }
                    });
                    const unit = document.createElement("span");
                    unit.className = "rules-unit";
                    unit.textContent = fmtMilInline(vals[item.key]);
                    ctrl.append(inp, unit);
                }
                row.append(labelWrap, ctrl);
                frag.appendChild(row);
            }
            host.replaceChildren(frag);
        }
    }

    updateRulesLiveHighlights();

    const notesEl = $("rules-notes");
    notesEl.replaceChildren();
    if (Array.isArray(data.notes) && data.notes.length) {
        for (const note of data.notes) {
            const li = document.createElement("li");
            li.textContent = note;
            notesEl.appendChild(li);
        }
        notesEl.hidden = false;
    } else {
        notesEl.hidden = true;
    }
}

async function refreshRulesPreview(rebuildFields = true) {
    syncRulesControlVisibility();
    const seq = ++rulesLoadSeq;
    try {
        const data = await callRules("preview", {
            options: currentRulesOptions(),
            overrides: rulesOverrides,
        });
        if (seq !== rulesLoadSeq) return;
        renderRulesEditor(data, rebuildFields);
        if (!rulesExportFolder && data.defaultFolder) rulesExportFolder = data.defaultFolder;
    } catch (error) {
        if (seq === rulesLoadSeq) rulesStatus(error.message, true);
    }
}

for (const tabBtn of document.querySelectorAll(".rules-tab")) {
    tabBtn.addEventListener("click", () => {
        const target = tabBtn.dataset.tab;
        for (const btn of document.querySelectorAll(".rules-tab")) {
            btn.setAttribute("aria-selected", String(btn.dataset.tab === target));
        }
        for (const pane of document.querySelectorAll(".rules-pane")) {
            pane.hidden = pane.dataset.pane !== target;
        }
    });
}

$("open-rules").onclick = async () => {
    if (working || rulesDialog.open) return;
    rulesStatus("");
    $("rules-open-folder").hidden = !rulesExportFolder;
    rulesDialog.showModal();
    await refreshRulesPreview(true);
};
$("close-rules").onclick = () => rulesDialog.close();
$("rules-reset").onclick = async () => {
    rulesOverrides = {};
    rulesStatus("");
    await refreshRulesPreview(true);
};
for (const control of [rulesLayers, rulesPrecision, rulesOuterCopper, rulesInnerCopper, rulesMaskColor, rulesEdgeType]) {
    control.addEventListener("change", () => {
        rulesOverrides = {};
        rulesStatus("");
        refreshRulesPreview(true);
    });
}
$("rules-open-folder").onclick = async () => {
    if (!rulesExportFolder) return;
    try {
        await rpc("openFolder", { path: rulesExportFolder });
    } catch (error) {
        rulesStatus(error.message, true);
    }
};
$("rules-apply").onclick = async () => {
    if (rulesBusy) return;
    rulesBusy = true;
    $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = true;
    try {
        rulesStatus("Applying JLCPCB rules to active PCB…");
        const resolved = await callRules("preview", {
            options: currentRulesOptions(),
            overrides: rulesOverrides,
        });
        renderRulesEditor(resolved, false);
        const replaceAll = $("rules-replace-all").checked;
        const applied = await rpc("applyPcbRules", {
            options: resolved.options,
            values: resolved.values,
            replaceAll,
        });
        const remNote = applied.removedCount > 0 ? ` · replaced ${applied.removedCount}` : "";
        rulesStatus(`Applied ${applied.appliedCount} rules to ${applied.boardName}${remNote} (Ctrl+Z to undo).`);
        setStatus(`Applied ${applied.appliedCount} JLCPCB rules to ${applied.boardName}`);
    } catch (error) {
        rulesStatus(error.message, true);
    } finally {
        rulesBusy = false;
        $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = false;
    }
};
$("rules-export").onclick = async () => {
    if (rulesBusy) return;
    rulesBusy = true;
    $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = true;
    try {
        const fileName = rulesState?.filename || "JLCPCB.RUL";
        const defaultDir = activePcbFolder || rulesExportFolder || "";
        let targetPath = null;
        try {
            targetPath = await rpc("saveFile", { directory: defaultDir, fileName });
        } catch (error) {
            if (/Unknown panel action/i.test(error?.message || "")) {
                const folder = await rpc("chooseFolder", { path: defaultDir });
                if (folder) targetPath = folder.replace(/[\\/]+$/, "") + "\\" + fileName;
            } else {
                throw error;
            }
        }
        if (!targetPath) return;
        rulesStatus("Generating .RUL file…");
        const exported = await callRules("export", {
            path: targetPath,
            options: currentRulesOptions(),
            overrides: rulesOverrides,
        });
        rulesExportFolder = exported.folder || rulesExportFolder;
        $("rules-open-folder").hidden = !rulesExportFolder;
        rulesStatus(`Saved ${exported.filename} (${exported.ruleCount} rules) to ${exported.folder}`);
        setStatus(`Exported ${exported.filename}`);
    } catch (error) {
        rulesStatus(error.message, true);
    } finally {
        rulesBusy = false;
        $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = false;
    }
};
$("rules-export-pack").onclick = async () => {
    if (rulesBusy) return;
    rulesBusy = true;
    $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = true;
    try {
        const folder = await rpc("chooseFolder", { path: activePcbFolder || rulesExportFolder || "" });
        if (!folder) return;
        rulesStatus("Generating preset pack…");
        const exported = await callRules("exportPack", { path: folder });
        rulesExportFolder = exported.folder || folder;
        $("rules-open-folder").hidden = !rulesExportFolder;
        rulesStatus(`Saved ${exported.count} JLCPCB .RUL preset files to ${rulesExportFolder}`);
        setStatus(`Exported ${exported.count} JLCPCB .RUL presets`);
    } catch (error) {
        rulesStatus(error.message, true);
    } finally {
        rulesBusy = false;
        $("rules-apply").disabled = $("rules-export").disabled = $("rules-export-pack").disabled = false;
    }
};

const stackupDialog = $("stackup-dialog");
const stackupLayers = $("stackup-layers");
const stackupThickness = $("stackup-thickness");
const stackupOuterCopper = $("stackup-outer-copper");
const stackupInnerCopper = $("stackup-inner-copper");
const stackupInnerCopperWrap = $("stackup-inner-copper-wrap");
const stackupTemplate = $("stackup-template");
let stackupState = null;
let stackupBoardInfo = null;
let stackupPendingConfirm = null;
let stackupLayerRoles = {};
let stackupExportFolder = "";
let stackupLoadSeq = 0;
let stackupBusy = false;

async function callStackup(stackupAction, payload = {}) {
    try {
        return await rpc("stackup", { stackupAction, ...payload });
    } catch (error) {
        if (/Unknown panel action/i.test(error?.message || "")) {
            return await rpc("settings", { stackupAction, ...payload });
        }
        throw error;
    }
}

function stackupStatus(text, isError = false) {
    const el = $("stackup-status");
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle("error", isError);
}

function currentStackupOptions(keepTemplate = false) {
    return {
        layers: Number(stackupLayers.value),
        boardThickness: Number(stackupThickness.value) || 1.6,
        outerCopper: stackupOuterCopper.value,
        innerCopper: stackupInnerCopper.value,
        templateCode: keepTemplate ? stackupTemplate.value : "",
    };
}

function syncStackupControlVisibility() {
    const layers = Number(stackupLayers.value);
    stackupInnerCopperWrap.hidden = layers < 4;
    const outer2 = stackupOuterCopper.querySelector('option[value="2"]');
    if (outer2) {
        outer2.disabled = layers >= 8;
        if (layers >= 8 && stackupOuterCopper.value === "2") stackupOuterCopper.value = "1";
    }
    const inner2 = stackupInnerCopper.querySelector('option[value="2"]');
    if (inner2) {
        inner2.disabled = layers >= 8;
        if (layers >= 8 && stackupInnerCopper.value === "2") stackupInnerCopper.value = "1";
    }
}

function renderStackupPreview(data) {
    stackupState = data;
    const cfg = data.options || {};
    // Sync thickness dropdown choices
    const tChoices = data.thicknessChoices || [1.6];
    stackupThickness.replaceChildren();
    for (const t of tChoices) {
        const opt = document.createElement("option");
        opt.value = String(t);
        opt.textContent = `${t} mm`;
        stackupThickness.appendChild(opt);
    }
    stackupThickness.value = String(cfg.boardThickness ?? tChoices[0]);

    // Sync JLCPCB template dropdown
    stackupTemplate.replaceChildren();
    for (const tmpl of data.templates || []) {
        const opt = document.createElement("option");
        opt.value = tmpl.code;
        const tags = [];
        if (tmpl.default) tags.push("Default");
        tags.push(tmpl.fee > 0 ? `+$${tmpl.fee}` : "Free");
        opt.textContent = `${tmpl.code} (${tags.join(" · ")})`;
        stackupTemplate.appendChild(opt);
    }
    if (data.selected?.code) stackupTemplate.value = data.selected.code;

    $("stackup-filename").textContent = data.filename || "JLCPCB.stackup";
    const src = data.selected?.source;
    const badge = $("stackup-source-badge");
    badge.textContent = src === "live" ? "Live JLCPCB" : (src === "standard" ? "Standard FR-4" : "Offline fallback");
    const tot = Number(data.totalThicknessMm) || 0;
    $("stackup-total").textContent = `Total: ${tot.toFixed(3)} mm (${(tot / 0.0254).toFixed(1)} mil)`;

    // Build visual stackup table
    const table = document.createElement("table");
    table.className = "stackup-table";
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    for (const [label, cls] of [["Layer", ""], ["Type", ""], ["Material", ""], ["Thickness", "num"], ["Dk (εr)", "num"]]) {
        const th = document.createElement("th");
        th.textContent = label;
        if (cls) th.className = cls;
        htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const layer of data.layers || []) {
        const tr = document.createElement("tr");
        if (layer.category === "copper") tr.className = "stackup-row-copper";
        else if (layer.category === "solder") tr.className = "stackup-row-solder";

        const tdName = document.createElement("td");
        tdName.className = "stackup-layer-name";
        const swatch = document.createElement("span");
        const swKind = layer.category === "copper"
            ? (layer.role === "INTERNAL_PLANE" ? "plane" : "signal")
            : layer.category;
        swatch.className = `stackup-swatch ${swKind}`;
        tdName.append(swatch, document.createTextNode(layer.name));

        const tdType = document.createElement("td");
        if (layer.editableRole) {
            const sel = document.createElement("select");
            sel.className = "stackup-role-select";
            sel.setAttribute("aria-label", `${layer.name} type`);
            for (const [val, lbl] of [["SIGNAL", "Signal"], ["INTERNAL_PLANE", "Plane"]]) {
                const o = document.createElement("option");
                o.value = val;
                o.textContent = lbl;
                sel.appendChild(o);
            }
            sel.value = layer.role;
            sel.addEventListener("change", () => {
                stackupLayerRoles[layer.name] = sel.value;
                swatch.className = `stackup-swatch ${sel.value === "INTERNAL_PLANE" ? "plane" : "signal"}`;
            });
            tdType.appendChild(sel);
        } else {
            const roleMap = {
                SOLDER_MASK: "Solder Mask",
                SIGNAL: "Signal",
                INTERNAL_PLANE: "Plane",
                PREPREG: "Prepreg",
                CORE: "Core",
            };
            tdType.textContent = roleMap[layer.role] || layer.role;
        }

        const tdMat = document.createElement("td");
        tdMat.textContent = layer.material || "";

        const tdThick = document.createElement("td");
        tdThick.className = "num";
        const tMm = Number(layer.thicknessMm) || 0;
        tdThick.textContent = `${tMm.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")} mm (${(tMm / 0.0254).toFixed(2)} mil)`;

        const tdDk = document.createElement("td");
        tdDk.className = "num";
        tdDk.textContent = layer.dk != null ? String(layer.dk) : "—";

        tr.append(tdName, tdType, tdMat, tdThick, tdDk);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    $("stackup-table-wrap").replaceChildren(table);
}

function updateStackupDowngradeNotice(confirmPayload = null) {
    const box = $("stackup-downgrade-warn");
    const textEl = $("stackup-downgrade-text");
    const bar = $("stackup-confirm-bar");
    const boardBadge = $("stackup-board-badge");
    const curL = Number(stackupBoardInfo?.currentLayers || 0);
    const targetL = Number(stackupLayers.value || 0);
    if (stackupBoardInfo?.available && curL > 0) {
        boardBadge.textContent = `Board: ${curL}L`;
        boardBadge.title = `${stackupBoardInfo.boardName} currently has ${curL} copper layers`;
        boardBadge.hidden = false;
    } else {
        boardBadge.hidden = true;
    }

    if (confirmPayload) {
        stackupPendingConfirm = confirmPayload;
        textEl.textContent = `⚠ ${confirmPayload.message}`;
        bar.hidden = false;
        box.hidden = false;
        return;
    }
    stackupPendingConfirm = null;
    bar.hidden = true;
    if (curL > 0 && targetL > 0 && targetL < curL) {
        textEl.textContent = `⚠ Warning: ${stackupBoardInfo.boardName} currently has ${curL} copper layers, while this stackup has ${targetL} layers. Applying it will remove inner layers and may delete routing/planes on those layers.`;
        box.hidden = false;
    } else {
        box.hidden = true;
    }
}

async function refreshStackupBoardInfo() {
    try {
        stackupBoardInfo = await rpc("pcbStackupInfo");
    } catch {
        stackupBoardInfo = null;
    }
    updateStackupDowngradeNotice(null);
}

async function refreshStackupPreview(keepTemplate = false) {
    syncStackupControlVisibility();
    updateStackupDowngradeNotice(null);
    const seq = ++stackupLoadSeq;
    stackupStatus("Loading JLCPCB stackups…");
    try {
        const data = await callStackup("preview", {
            options: currentStackupOptions(keepTemplate),
            layerRoles: stackupLayerRoles,
        });
        if (seq !== stackupLoadSeq) return;
        renderStackupPreview(data);
        updateStackupDowngradeNotice(null);
        if (!stackupExportFolder && data.defaultFolder) stackupExportFolder = data.defaultFolder;
        stackupStatus("");
    } catch (error) {
        if (seq === stackupLoadSeq) stackupStatus(error.message, true);
    }
}

async function runStackupApply(confirmed = false) {
    if (stackupBusy) return;
    stackupBusy = true;
    $("stackup-apply").disabled = $("stackup-export").disabled = $("stackup-export-pack").disabled = true;
    $("stackup-confirm-apply").disabled = $("stackup-confirm-cancel").disabled = true;
    try {
        stackupStatus("Applying JLCPCB stackup to active PCB…");
        const generated = await callStackup("generateText", {
            options: currentStackupOptions(true),
            layerRoles: stackupLayerRoles,
        });
        const res = await rpc("applyPcbStackup", {
            stackupText: generated.stackupText,
            targetLayers: generated.layers,
            layerSpecs: generated.layerSpecs || [],
            confirmed,
        });
        if (res.needsConfirm) {
            stackupBoardInfo = {
                available: true,
                boardName: res.boardName,
                currentLayers: res.currentLayers,
            };
            updateStackupDowngradeNotice(res);
            stackupStatus("Confirmation required before reducing layer count.", true);
            return;
        }
        await refreshStackupBoardInfo();
        stackupStatus(res.message || `Applied ${generated.code} to ${res.boardName}.`);
        setStatus(`Applied ${generated.code} (L1–L${generated.layers}) to ${res.boardName}`);
    } catch (error) {
        stackupStatus(error.message, true);
    } finally {
        stackupBusy = false;
        $("stackup-apply").disabled = $("stackup-export").disabled = $("stackup-export-pack").disabled = false;
        $("stackup-confirm-apply").disabled = $("stackup-confirm-cancel").disabled = false;
    }
}

$("open-stackup").onclick = async () => {
    if (working || stackupDialog.open) return;
    stackupStatus("");
    $("stackup-open-folder").hidden = !(activePcbFolder || stackupExportFolder);
    stackupDialog.showModal();
    await Promise.all([refreshStackupBoardInfo(), refreshStackupPreview(true)]);
};
$("close-stackup").onclick = () => stackupDialog.close();
$("stackup-apply").onclick = () => runStackupApply(false);
$("stackup-confirm-apply").onclick = () => runStackupApply(true);
$("stackup-confirm-cancel").onclick = () => {
    updateStackupDowngradeNotice(null);
    stackupStatus("Stackup apply cancelled.");
};
for (const ctrl of [stackupLayers, stackupThickness, stackupOuterCopper, stackupInnerCopper]) {
    ctrl.addEventListener("change", () => {
        if (ctrl === stackupLayers) stackupLayerRoles = {};
        refreshStackupPreview(false);
    });
}
stackupTemplate.addEventListener("change", () => refreshStackupPreview(true));
$("stackup-open-folder").onclick = async () => {
    const dir = stackupExportFolder || activePcbFolder;
    if (!dir) return;
    try {
        await rpc("openFolder", { path: dir });
    } catch (error) {
        stackupStatus(error.message, true);
    }
};
$("stackup-export").onclick = async () => {
    if (stackupBusy) return;
    stackupBusy = true;
    $("stackup-export").disabled = $("stackup-export-pack").disabled = true;
    try {
        const fileName = stackupState?.filename || "JLCPCB.stackup";
        const defaultDir = activePcbFolder || stackupExportFolder || "";
        let targetPath = null;
        try {
            targetPath = await rpc("saveFile", {
                directory: defaultDir,
                fileName,
                title: "Save Altium Layer Stackup (.stackup)",
                filter: "Altium Layer Stackup (*.stackup)|*.stackup|All files (*.*)|*.*",
                defaultExt: "stackup",
            });
        } catch (error) {
            if (/Unknown panel action/i.test(error?.message || "")) {
                const folder = await rpc("chooseFolder", { path: defaultDir });
                if (folder) targetPath = folder.replace(/[\\/]+$/, "") + "\\" + fileName;
            } else {
                throw error;
            }
        }
        if (!targetPath) return;
        stackupStatus("Generating .stackup file…");
        const exported = await callStackup("export", {
            path: targetPath,
            options: currentStackupOptions(true),
            layerRoles: stackupLayerRoles,
        });
        stackupExportFolder = exported.folder || stackupExportFolder;
        $("stackup-open-folder").hidden = !stackupExportFolder;
        stackupStatus(`Saved ${exported.filename} (L1–L${exported.layerCount}, ${exported.totalThicknessMm} mm) to ${exported.folder}`);
        setStatus(`Exported ${exported.filename}`);
    } catch (error) {
        stackupStatus(error.message, true);
    } finally {
        stackupBusy = false;
        $("stackup-export").disabled = $("stackup-export-pack").disabled = false;
    }
};
$("stackup-export-pack").onclick = async () => {
    if (stackupBusy) return;
    stackupBusy = true;
    $("stackup-export").disabled = $("stackup-export-pack").disabled = true;
    try {
        const folder = await rpc("chooseFolder", { path: activePcbFolder || stackupExportFolder || "" });
        if (!folder) return;
        stackupStatus("Generating standard JLCPCB .stackup pack…");
        const exported = await callStackup("exportPack", { path: folder });
        stackupExportFolder = exported.folder || folder;
        $("stackup-open-folder").hidden = !stackupExportFolder;
        stackupStatus(`Saved ${exported.count} JLCPCB .stackup files to ${stackupExportFolder}`);
        setStatus(`Exported ${exported.count} JLCPCB .stackup presets`);
    } catch (error) {
        stackupStatus(error.message, true);
    } finally {
        stackupBusy = false;
        $("stackup-export").disabled = $("stackup-export-pack").disabled = false;
    }
};

const settingsDialog = $("settings");
const libraryFolder = $("library-folder");
const footprintsFolder = $("footprints-folder");
const resistorStyleSelect = $("resistor-style-select");
const passiveSpanSelect = $("passive-span-select");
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

function syncPassiveSpanState() {
    passiveSpanSelect.disabled = resistorStyleSelect.value === "lcsc";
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
        resistorStyleSelect.value = savedSettings.resistorStyle || "iec";
        passiveSpanSelect.value = savedSettings.passiveSpan || "300";
        syncPassiveSpanState();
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
resistorStyleSelect.addEventListener("change", syncPassiveSpanState);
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
    resistorStyleSelect.value = savedSettings.defaultResistorStyle || "iec";
    passiveSpanSelect.value = savedSettings.defaultPassiveSpan || "300";
    syncPassiveSpanState();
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
        await rpc("settings", {
            save: true,
            publications: libraryFolder.value.trim(),
            footprints: footprintsFolder.value.trim(),
            resistorStyle: resistorStyleSelect.value,
            passiveSpan: passiveSpanSelect.value,
        });
        settingsDialog.close();
        if (active && !cadPanel.hidden) showCad(active);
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
    if (event.ctrlKey && event.key.toLowerCase() === "f" && !dialog.open && !settingsDialog.open && !rulesDialog.open && !stackupDialog.open) {
        event.preventDefault();
        $("query").focus();
        return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || dialog.open || settingsDialog.open || rulesDialog.open || stackupDialog.open || cadZoom.open) return;
    const tag = event.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return;
    if (!active || cadPanel.hidden) return;
    const k = event.key.toLowerCase();
    const in3d = !$("cad-model").hidden;
    if (k === "2" && in3d) {
        event.preventDefault();
        switchTo2D(true);
    } else if (k === "3" && !in3d && model3dState === "ready") {
        event.preventDefault();
        $("cad-view-3d").click();
    } else if (k === "m" && !in3d && !$("cad-measure-btn").hidden) {
        event.preventDefault();
        openFootprintMeasure();
    } else if (k === "c" && in3d && !$("cad-comp-toggle").hidden) {
        event.preventDefault();
        $("cad-comp-toggle").click();
    } else if (k === "p" && in3d && !$("cad-pcb-opacity").hidden) {
        event.preventDefault();
        $("cad-pcb-opacity").click();
    }
});
boot().catch(error => setStatus(error.message, true));
