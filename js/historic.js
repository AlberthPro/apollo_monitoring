"use strict";

/* ==========================================================
   MÓDULO HISTÓRICO: Búsqueda por API y rango de fechas
   Endpoint: POST /rad/endpoints:api/searchHistorico
   Depende de app.js (state, CONFIG, TableEngine, normalizeBusinessItem,
   normalizeResponseDocument, statusClass, formatDuration, apiName,
   escapeHtml, openDetail, toIsoDate, isoToApiDate, Loader, buildAuthHeader)
   ========================================================== */

const HISTORIC_CONFIG = {
    endpoint: "/rad/endpoints:api/searchHistorico",
    useAuth: false,          // Cambia a true si searchHistorico requiere Basic Auth
    pageSize: 200,
    concurrency: 3,          // Sesiones simultáneas al resolver timestamps en searchResponses
};

const historicState = {
    records: new Map(),      // id -> registro normalizado
    statusFilter: "all",
    limit: HISTORIC_CONFIG.pageSize,
    dateStart: "",           // "yyyy-MM-dd"
    dateEnd: "",             // "yyyy-MM-dd"
    apiQuery: "",
    rangeApiDates: [],       // ["20261221", "20261222", "20261223"]
    sessionQueue: [],        // cola de sessionIds pendientes de resolver fecha/hora
    resolvedSessions: new Map(), // `${sessionId}|${apiDate}` -> responses[]
    sessionBestDate: new Map(),  // sessionId -> "yyyyMMdd" donde se encontraron respuestas
    activeWorkers: 0,
    searchGeneration: 0,
};

const HISTORIC_DATETIME_FORMATTER = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
});

function formatHistoricDateTime(ts) {
    if (!ts || ts <= 0) return "";
    return HISTORIC_DATETIME_FORMATTER.format(ts);
}

/** Genera todos los días en formato API ("yyyyMMdd") entre dateStart y dateEnd ("yyyy-MM-dd") */
function buildApiDateRange(startIso, endIso) {
    if (!startIso || !endIso) return [];
    const dates = [];
    const [sy, sm, sd] = startIso.split("-").map(Number);
    const [ey, em, ed] = endIso.split("-").map(Number);

    const cursor = new Date(sy, sm - 1, sd);
    const last = new Date(ey, em - 1, ed);

    // Límite defensivo de 60 días para no saturar peticiones si eligen un rango enorme
    let guard = 0;
    while (cursor <= last && guard < 62) {
        dates.push(isoToApiDate(toIsoDate(cursor)));
        cursor.setDate(cursor.getDate() + 1);
        guard++;
    }
    return dates;
}

const histAutocomplete = {
    cachedList: [],          // [{ name, lower, block }]
    lastRecordsSize: -1,
    lastHistoricSize: -1,
    activeIndex: -1,
    visibleItems: [],
    rafId: 0,
};

/** Llena sugerencias de autocompletado con las APIs que ya se conocen en memoria */
function refreshHistoricApiSuggestions() {
    const liveSize = state.records.size;
    const histSize = historicState.records.size;

    if (
        liveSize === histAutocomplete.lastRecordsSize &&
        histSize === histAutocomplete.lastHistoricSize
    ) {
        return;
    }

    const catalog = new Map(); // apiName -> buildingBlock
    const collect = (map) => {
        for (const r of map.values()) {
            const clean = apiName(r).trim();
            // Ignora vacíos, "(sin nombre)" y variables sin resolver como "%operation%"
            if (!clean || clean === "(sin nombre)" || /^%.*%$/.test(clean)) continue;

            if (!catalog.has(clean)) {
                const block = (r.buildingBlock && r.buildingBlock !== "(sin bloque)" && !/^%.*%$/.test(r.buildingBlock))
                    ? r.buildingBlock
                    : "";
                catalog.set(clean, block);
            }
        }
    };

    collect(state.records);
    collect(historicState.records);

    histAutocomplete.cachedList = [...catalog.entries()]
        .sort((a, b) => a[0].localeCompare(b[0], CONFIG.locale))
        .map(([name, block]) => ({
            name,
            lower: name.toLowerCase(),
            block,
        }));

    histAutocomplete.lastRecordsSize = liveSize;
    histAutocomplete.lastHistoricSize = histSize;
}

/** Resalta el fragmento buscado sin usar innerHTML inseguro */
function highlightApiMatch(text, queryLower) {
    if (!queryLower) return escapeHtml(text);
    const idx = text.toLowerCase().indexOf(queryLower);
    if (idx === -1) return escapeHtml(text);

    const before = escapeHtml(text.slice(0, idx));
    const match = escapeHtml(text.slice(idx, idx + queryLower.length));
    const after = escapeHtml(text.slice(idx + queryLower.length));
    return `${before}<span class="hist-ac-match">${match}</span>${after}`;
}

function closeHistoricDropdown() {
    const menu = $("#histApiDropdown");
    if (!menu) return;
    menu.hidden = true;
    menu.style.display = "none";
    histAutocomplete.activeIndex = -1;
}

function selectHistoricSuggestion(name) {
    const input = $("#histApiName");
    if (!input || !name) return;
    input.value = name;
    closeHistoricDropdown();
    input.focus();
}

function renderHistoricDropdown(rawQuery) {
    const menu = $("#histApiDropdown");
    if (!menu) return;

    refreshHistoricApiSuggestions();

    const q = String(rawQuery || "").trim().toLowerCase();
    const all = histAutocomplete.cachedList;

    if (!all.length) {
        closeHistoricDropdown();
        return;
    }

    // Sin texto escrito -> máximo 10 sugerencias iniciales.
    // Escribiendo -> sugiere hasta 15 coincidencias filtradas.
    const maxItems = q ? 15 : 10;

    const starts = [];
    const contains = [];

    for (let i = 0; i < all.length; i++) {
        const item = all[i];
        if (!q) {
            starts.push(item);
            if (starts.length >= maxItems) break;
        } else if (item.lower.startsWith(q)) {
            starts.push(item);
        } else if (item.lower.includes(q)) {
            contains.push(item);
        }
    }

    const totalMatches = q ? (starts.length + contains.length) : all.length;
    const matches = [...starts, ...contains].slice(0, maxItems);

    if (!matches.length || (matches.length === 1 && matches[0].lower === q)) {
        closeHistoricDropdown();
        return;
    }

    histAutocomplete.visibleItems = matches;
    histAutocomplete.activeIndex = -1;

    let html = matches.map((item, idx) => `
        <div class="hist-ac-item" role="option" data-ac-index="${idx}" data-ac-value="${escapeHtml(item.name)}">
            <span class="hist-ac-name">${highlightApiMatch(item.name, q)}</span>
            ${item.block ? `<span class="hist-ac-block">${escapeHtml(item.block)}</span>` : ""}
        </div>
    `).join("");

    if (totalMatches > matches.length) {
        const hint = q
            ? `Mostrando ${matches.length} de ${totalMatches} coincidencias`
            : `Sugerencias iniciales (${matches.length} de ${totalMatches}) · escribe para filtrar`;
        html += `<div class="hist-ac-footer">${hint}</div>`;
    }

    menu.innerHTML = html;
    menu.hidden = false;
    menu.style.display = "block";
}

/** Programa el pintado en el siguiente frame disponible sin trabar el teclado */
function scheduleHistoricDropdown() {
    cancelAnimationFrame(histAutocomplete.rafId);
    histAutocomplete.rafId = requestAnimationFrame(() => {
        const input = $("#histApiName");
        if (input && document.activeElement === input) {
            renderHistoricDropdown(input.value);
        }
    });
}

function updateActiveDropdownItem() {
    const items = $$("#histApiDropdown .hist-ac-item");
    items.forEach((el, idx) => {
        const active = idx === histAutocomplete.activeIndex;
        el.classList.toggle("is-active", active);
        if (active) el.scrollIntoView({ block: "nearest" });
    });
}

/** Consulta POST /rad/endpoints:api/searchHistorico */
async function searchHistoricApi() {
    const apiInput = $("#histApiName").value.trim();
    const dateStart = $("#histDateStart").value;
    const dateEnd = $("#histDateEnd").value;
    const tbody = $("#historicBody");

    if (!apiInput) {
        alert("Ingresa el nombre del API u operación a consultar.");
        $("#histApiName").focus();
        return;
    }
    if (!dateStart || !dateEnd) {
        alert("Selecciona la fecha inicial y la fecha final.");
        return;
    }
    if (dateStart > dateEnd) {
        alert("La fecha 'Desde' no puede ser mayor que la fecha 'Hasta'.");
        return;
    }

    const gen = ++historicState.searchGeneration;
    historicState.records.clear();
    historicState.sessionQueue = [];
    historicState.activeWorkers = 0;
    historicState.limit = HISTORIC_CONFIG.pageSize;
    historicState.dateStart = dateStart;
    historicState.dateEnd = dateEnd;
    historicState.apiQuery = apiInput;
    historicState.rangeApiDates = buildApiDateRange(dateStart, dateEnd);

    $("#histBanner").hidden = true;
    $("#histFilterToolbar").hidden = true;
    $("#btnLoadMoreHistoric").style.display = "none";
    tbody.innerHTML = `<tr><td colspan="8">${Loader.spinner(`Consultando histórico de ${apiInput} (${dateStart} a ${dateEnd})…`)}</td></tr>`;

    Loader.start();
    try {
        const url = currentEnvironment().host + HISTORIC_CONFIG.endpoint;
        const headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        };
        if (HISTORIC_CONFIG.useAuth || CONFIG.auth?.business) {
            headers.Authorization = buildAuthHeader();
        }

        const payload = {
            dateStart,
            dateEnd,
            apiName: apiInput,
        };

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs * 2);

        let data;
        try {
            const response = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
            if (!response.ok) throw new Error("HTTP " + response.status);
            data = await response.json();
        } finally {
            clearTimeout(timeout);
        }

        if (gen !== historicState.searchGeneration) return;

        const rawList = data?.results || data?.Items || data?.items || [];
        const uniqueSessions = new Set();
        let seq = 0;

        rawList.forEach((item) => {
            // Ignorar items vacíos {}, 0, strings vacíos o sin llaves válidas
            if (!item || item === 0 || item === "0") return;
            let parsed = item;
            if (typeof item === "string") {
                if (!item.trim() || item.trim() === "0" || item.trim() === "{}") return;
                try { parsed = JSON.parse(item.trim()); } catch { return; }
            }
            if (typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0) return;

            const record = normalizeBusinessItem(parsed);
            if (!record.id) return;

            // En histórico NO usamos Date.now() como hora real para no mostrar la hora actual por error
            record.receivedAt = 0;
            record.historicSeq = ++seq;
            record.isHistoric = true;
            record._resolvedDateFormatted = "";
            record._historicApiDate = ""; // "yyyyMMdd" donde se encontró su response

            historicState.records.set(record.id, record);
            if (record.sessionId) uniqueSessions.add(record.sessionId);
        });

        TableEngine.resetFilters("historicHeader");
        fillHistoricBlockSelect();

        $("#histBanner").hidden = false;
        $("#histBannerText").innerHTML = `API <b>${escapeHtml(apiInput)}</b> · Rango <b>${escapeHtml(dateStart)}</b> al <b>${escapeHtml(dateEnd)}</b> · <b>${historicState.records.size}</b> registros`;
        $("#histFilterToolbar").hidden = historicState.records.size === 0;

        renderHistoricTable();

        // Encolar sesiones para buscar su startTime/timestamp real en searchResponses
        historicState.sessionQueue = [...uniqueSessions];
        updateHistoricProgressText();
        pumpHistoricTimestamps(gen);

    } catch (error) {
        if (gen !== historicState.searchGeneration) return;
        const msg = error.name === "AbortError" ? "Tiempo de espera agotado" : error.message;
        tbody.innerHTML = `<tr><td colspan="8"><p class="error-text" style="text-align:center;">Error al consultar searchHistorico: ${escapeHtml(msg)}</p></td></tr>`;
    } finally {
        Loader.stop();
    }
}

/** Consulta searchResponses probando las fechas del rango hasta hallar los uuids de esa sesión */
async function fetchHistoricSessionResponses(sessionId, rangeDates) {
    const todayApi = isoToApiDate(toIsoDate(new Date()));
    const allFound = [];

    for (const apiDate of rangeDates) {
        const cacheKey = `${sessionId}|${apiDate}`;
        let docs = historicState.resolvedSessions.get(cacheKey);

        if (!docs) {
            let url = state.baseUrl + CONFIG.endpoints.responses + encodeURIComponent(sessionId);
            if (apiDate && apiDate !== todayApi) {
                url += (url.includes("?") ? "&" : "?") + "fromDate=" + encodeURIComponent(apiDate);
            }
            try {
                const data = await fetchJson(url, { auth: CONFIG.auth.responses });
                const rawDocs = data?.resultDocuments || data?.results || [];
                docs = rawDocs.map(normalizeResponseDocument).map((d) => ({ ...d, _apiDate: apiDate }));
            } catch {
                docs = [];
            }
            historicState.resolvedSessions.set(cacheKey, docs);
        }

        if (docs.length > 0) {
            allFound.push(...docs);
            if (!historicState.sessionBestDate.has(sessionId)) {
                historicState.sessionBestDate.set(sessionId, apiDate);
            }
        }
    }

    // También alimentamos state.responsesBySession para que openDetail() las tenga listas en caché
    if (allFound.length > 0) {
        const existing = state.responsesBySession.get(sessionId) || [];
        const mergedByUuid = new Map();
        [...existing, ...allFound].forEach((r, idx) => {
            mergedByUuid.set(r.uuid || `${sessionId}-${idx}`, r);
        });
        state.responsesBySession.set(sessionId, [...mergedByUuid.values()]);
    }

    return allFound;
}

function updateHistoricProgressText() {
    const el = $("#histResolveProgress");
    if (!el) return;
    const pending = historicState.sessionQueue.length + historicState.activeWorkers;
    el.textContent = pending > 0
        ? `Sincronizando fechas desde searchResponses (${pending} sesiones restantes)…`
        : (historicState.records.size > 0 ? "Fechas sincronizadas ✓" : "");
}

/** Resuelve en segundo plano la columna Fecha/Hora correlacionando id <-> uuid en searchResponses */
function pumpHistoricTimestamps(gen) {
    if (gen !== historicState.searchGeneration) return;

    while (historicState.activeWorkers < HISTORIC_CONFIG.concurrency && historicState.sessionQueue.length > 0) {
        const sessionId = historicState.sessionQueue.shift();
        historicState.activeWorkers++;
        updateHistoricProgressText();

        fetchHistoricSessionResponses(sessionId, historicState.rangeApiDates)
            .then((responses) => {
                if (gen !== historicState.searchGeneration) return;

                let updatedAny = false;
                for (const r of historicState.records.values()) {
                    if (r.sessionId !== sessionId) continue;
                    const match = responses.find((res) => res.uuid && res.uuid === r.id);
                    if (match && match.timestampMs > 0) {
                        r.apiTimestamp = match.timestampMs;
                        r._historicApiDate = match._apiDate || historicState.sessionBestDate.get(sessionId) || "";
                        r._resolvedDateFormatted = formatHistoricDateTime(match.timestampMs);
                        r.correlatedResponse = match;
                        updatedAny = true;

                        // Actualización quirúrgica de la celda de fecha si la fila está visible
                        const cell = document.querySelector(`#historicBody tr[data-id="${CSS.escape(r.id)}"] td.hist-date-cell`);
                        if (cell) {
                            cell.innerHTML = `<span class="hist-date-pill">${escapeHtml(r._resolvedDateFormatted)}</span>`;
                        }
                    } else {
                        const cell = document.querySelector(`#historicBody tr[data-id="${CSS.escape(r.id)}"] td.hist-date-cell`);
                        if (cell && !r.apiTimestamp) {
                            cell.innerHTML = `<span class="hist-date-fallback">${escapeHtml(historicState.dateStart)} (sin log resp)</span>`;
                        }
                    }
                }

                // Cuando termina toda la cola, reordena una vez para que queden en orden cronológico exacto
                if (historicState.sessionQueue.length === 0 && historicState.activeWorkers === 1 && updatedAny) {
                    if (state.activeTab === "historic") renderHistoricTable();
                }
            })
            .finally(() => {
                historicState.activeWorkers--;
                updateHistoricProgressText();
                pumpHistoricTimestamps(gen);
            });
    }
}

function fillHistoricBlockSelect() {
    const select = $("#histSelectBlock");
    if (!select) return;
    const blocks = [...new Set([...historicState.records.values()].map((r) => r.buildingBlock))].sort();
    const selected = select.value;
    select.innerHTML = '<option value="">Todos los bloques</option>' + blocks.map((block) =>
        `<option ${block === selected ? "selected" : ""}>${escapeHtml(block)}</option>`
    ).join("");
}

function getVisibleHistoricRecords() {
    const text = ($("#histFilterText")?.value || "").trim().toLowerCase();
    const blockSelect = $("#histSelectBlock")?.value || "";

    const filtered = [...historicState.records.values()].filter((record) => {
        const statusMatches = historicState.statusFilter === "all" || String(record.status).charAt(0) === historicState.statusFilter;
        const blockMatches = !blockSelect || record.buildingBlock === blockSelect;
        const textMatches = !text || [
            record.operation, record.buildingBlock, record.product,
            record.sessionId, record.processInstanceId, record.api, record._resolvedDateFormatted
        ].join(" ").toLowerCase().includes(text);

        return statusMatches && blockMatches && textMatches;
    });

    return TableEngine.process("historicHeader", filtered, {
        operation: (r) => apiName(r),
        receivedAt_sort: (r) => r.apiTimestamp > 0 ? r.apiTimestamp : (r.historicSeq || 0),
    });
}

function buildHistoricRows(rows) {
    if (!rows.length) {
        return '<tr><td colspan="8" class="empty">Sin resultados históricos para los filtros seleccionados.</td></tr>';
    }

    return rows.map((r) => {
        let dateCellHtml;
        if (r._resolvedDateFormatted) {
            dateCellHtml = `<span class="hist-date-pill">${escapeHtml(r._resolvedDateFormatted)}</span>`;
        } else if (historicState.sessionQueue.includes(r.sessionId) || historicState.activeWorkers > 0) {
            dateCellHtml = `<span class="hist-date-loading">Sincronizando…</span>`;
        } else {
            dateCellHtml = `<span class="hist-date-fallback">${escapeHtml(historicState.dateStart)} — ${escapeHtml(historicState.dateEnd)}</span>`;
        }

        return `
        <tr class="clickable hist-row" data-id="${escapeHtml(r.id)}">
            <td class="hist-date-cell">${dateCellHtml}</td>
            <td><b>${escapeHtml(r.buildingBlock)}</b></td>
            <td title="${escapeHtml(r.operation)}">${escapeHtml(apiName(r))}</td>
            <td>${escapeHtml(r.method)}</td>
            <td><span class="pill ${statusClass(r.status)}">${r.status}</span></td>
            <td>${formatDuration(r.durationMs)}</td>
            <td>${escapeHtml(r.product)}</td>
            <td class="mono">${escapeHtml(r.sessionId)}</td>
        </tr>`;
    }).join("");
}

function renderHistoricTable() {
    const visible = getVisibleHistoricRecords();
    const slice = visible.slice(0, historicState.limit);
    $("#historicBody").innerHTML = buildHistoricRows(slice);

    const btnMore = $("#btnLoadMoreHistoric");
    if (visible.length > historicState.limit) {
        btnMore.style.display = "inline-block";
        btnMore.textContent = `Cargar más (${visible.length - historicState.limit} restantes)`;
    } else {
        btnMore.style.display = "none";
    }
}

/**
 * Abre el #drawer reutilizando openDetail() de app.js sin contaminar state.records en vivo.
 * Resuelve previamente todas las fechas del rango para esa sesión y ajusta state.historyDate
 * temporalmente durante la apertura para que searchResponses y searchRequest usen el fromDate correcto.
 */
async function openHistoricDetail(recordId) {
    const record = historicState.records.get(recordId);
    if (!record) return;

    // Asegurar que las respuestas históricas de esta sesión ya estén cargadas en caché
    if (!record.correlatedResponse && record.sessionId) {
        const drawer = $("#drawer");
        const content = $("#drawerContent") || drawer;
        content.innerHTML = `
            <button class="btn" id="btnCloseDrawer">Cerrar</button>
            <h3 style="margin:16px 0">Detalle de la llamada (Histórico)</h3>
            <div>${Loader.spinner("Buscando respuesta en logs históricos...")}</div>`;
        drawer.classList.add("open");
        $("#btnCloseDrawer").onclick = closeDetail;

        const responses = await fetchHistoricSessionResponses(record.sessionId, historicState.rangeApiDates);
        const match = responses.find((res) => res.uuid && res.uuid === record.id);
        if (match) {
            record.correlatedResponse = match;
            record._historicApiDate = match._apiDate || "";
            if (match.timestampMs > 0) {
                record.apiTimestamp = match.timestampMs;
                record._resolvedDateFormatted = formatHistoricDateTime(match.timestampMs);
                renderHistoricTable();
            }
        }
    }

    // Determinar el fromDate exacto ("yyyyMMdd") del registro para las APIs del drawer
    const targetApiDate =
        record._historicApiDate ||
        historicState.sessionBestDate.get(record.sessionId) ||
        historicState.rangeApiDates[0] ||
        "";

    const prevHistoryDate = state.historyDate;
    const prevSearchResults = state.searchResults;

    try {
        // Exponemos el registro en searchResults (donde openDetail ya busca como fallback)
        // y fijamos temporalmente historyDate para que searchRequest / searchResponses envíen fromDate
        state.historyDate = targetApiDate;
        state.searchResults = [record, ...prevSearchResults.filter((r) => r.id !== record.id)];

        // En openDetail(recordId) se hace loadResponses(sessionId, true); si el rango era de varios días
        // y este uuid estaba en un día específico, targetApiDate apuntará justo a ese archivo de log.
        await openDetail(record.id);
    } finally {
        state.historyDate = prevHistoryDate;
    }
}

function exportHistoricCsv() {
    const columns = ["fechaHora", "buildingBlock", "operation", "method", "status",
        "durationMs", "product", "sessionId", "processInstanceId"];
    const lines = getVisibleHistoricRecords().map((r) => {
        const rowObj = {
            ...r,
            fechaHora: r._resolvedDateFormatted || `${historicState.dateStart}..${historicState.dateEnd}`,
        };
        return columns.map((col) => `"${String(rowObj[col] ?? "").replace(/"/g, '""')}"`).join(",");
    });

    const csv = [columns.join(","), ...lines].join("\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = `historico_${historicState.apiQuery || "api"}_${historicState.dateStart}_${historicState.dateEnd}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
}

function initHistoricModule() {
    if (!$("#tab-historic")) return;

    // Inicializar fechas por defecto (últimos 3 días hasta hoy en formato yyyy-MM-dd)
    const today = new Date();
    const threeDaysAgo = new Date(today);
    threeDaysAgo.setDate(today.getDate() - 2);

    const todayIso = toIsoDate(today);
    $("#histDateStart").value = toIsoDate(threeDaysAgo);
    $("#histDateEnd").value = todayIso;
    $("#histDateStart").max = todayIso;
    $("#histDateEnd").max = todayIso;

    // Registrar encabezados con TableEngine (mismos filtros tipo Excel y ordenamiento que Transacciones)
    TableEngine.register("historicHeader", {
        defaultSort: { field: "receivedAt", direction: "desc" },
        onChange: () => renderHistoricTable(),
    });

    // Eventos de búsqueda y autocompletado fluido
    const apiInput = $("#histApiName");
    const dropdown = $("#histApiDropdown");

    $("#btnHistSearch").addEventListener("click", () => {
        closeHistoricDropdown();
        searchHistoricApi();
    });

    apiInput.addEventListener("focus", scheduleHistoricDropdown);
    apiInput.addEventListener("input", scheduleHistoricDropdown);

    apiInput.addEventListener("keydown", (e) => {
        const isOpen = dropdown && !dropdown.hidden;
        const count = histAutocomplete.visibleItems.length;

        if (isOpen && count > 0) {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                histAutocomplete.activeIndex = (histAutocomplete.activeIndex + 1) % count;
                updateActiveDropdownItem();
                return;
            }
            if (e.key === "ArrowUp") {
                e.preventDefault();
                histAutocomplete.activeIndex = (histAutocomplete.activeIndex - 1 + count) % count;
                updateActiveDropdownItem();
                return;
            }
            if (e.key === "Escape") {
                e.preventDefault();
                closeHistoricDropdown();
                return;
            }
            if (e.key === "Enter" && histAutocomplete.activeIndex >= 0) {
                e.preventDefault();
                const chosen = histAutocomplete.visibleItems[histAutocomplete.activeIndex];
                if (chosen) selectHistoricSuggestion(chosen.name);
                return;
            }
        }

        if (e.key === "Enter") {
            closeHistoricDropdown();
            searchHistoricApi();
        }
    });

    // mousedown con preventDefault evita que el input pierda el foco antes de seleccionar
    dropdown?.addEventListener("mousedown", (e) => {
        const item = e.target.closest("[data-ac-value]");
        if (!item) return;
        e.preventDefault();
        selectHistoricSuggestion(item.dataset.acValue);
    });

    // Cerrar el menú de sugerencias al hacer clic fuera del contenedor
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#histAutocompleteWrap")) {
            closeHistoricDropdown();
        }
    });

    // Eventos de filtrado local
    $$("[data-hist-status]").forEach((chip) => {
        chip.addEventListener("click", () => {
            historicState.statusFilter = chip.dataset.histStatus;
            $$("[data-hist-status]").forEach((c) => c.classList.toggle("active", c === chip));
            renderHistoricTable();
        });
    });

    const filterInput = $("#histFilterText");
    filterInput.addEventListener("input", debounce(renderHistoricTable, 250));
    filterInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") renderHistoricTable();
    });

    $("#histSelectBlock").addEventListener("change", renderHistoricTable);
    $("#btnHistExport").addEventListener("click", exportHistoricCsv);
    $("#btnLoadMoreHistoric").addEventListener("click", () => {
        historicState.limit += HISTORIC_CONFIG.pageSize;
        renderHistoricTable();
    });

    // Clic en fila -> abre el #drawer correlacionando respuestas históricas
    $("#historicBody").addEventListener("click", (e) => {
        const row = e.target.closest("tr[data-id]");
        if (row) openHistoricDetail(row.dataset.id);
    });
}

initHistoricModule();