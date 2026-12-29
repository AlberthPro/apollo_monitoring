"use strict";

/* ==========================================================
   MÓDULO webMethods: diagrama BPM de los pasos de un proceso
   Depende de app.js (state, getInstanceSteps, getWebhookMessages,
   getTaskData, loadResponses, findCorrelatedResponse, buildAuthHeader,
   currentEnvironment, Loader, etc.)

   ÍNDICE
   1. CONFIGURACIÓN DEL DIAGRAMA Y RESUBMIT
   2. CLASIFICACIÓN DE PASOS Y CORRELACIÓN
   3. BÚSQUEDA (padre, hijos, pasos, webhook)
   4. DISEÑO (posición de cada objeto)
   5. DIBUJO SVG (incluye botón Reenviar en hover)
   6. RESUMEN Y RENDER
   7. PANEL DE DETALLE DEL PASO
   7B. RESUBMIT STEP (reconstrucción de TaskData canónico + modal editor)
   8. EVENTOS Y ZOOM
   ========================================================== */


/* ==========================================================
   1. CONFIGURACIÓN DEL DIAGRAMA Y RESUBMIT
   ========================================================== */

/**
 * Configuración del servicio Resubmit en webMethods.
 * Usa el host y credenciales Basic Auth del ambiente activo (DEV / QA / PROD).
 */
const BPM_RESUBMIT_CONFIG = {
    basePath: "/rad/BC_SRV_Transversales.api.provider:bpm/v1/resubmitTask/execute",
    method: "PATCH",
    // true  -> envía { resubmitTask: { stepName, stepId, processInstanceId, taskData } }
    // false -> envía { stepName, stepId, processInstanceId, taskData } directo en la raíz
    wrapRootWithOperationName: true,
    rootWrapperKey: "resubmitTask",
};

/** Prefijo del STEPLABEL -> tipo de objeto BPM. */
const BPM_TYPES = {
    EVI: { kind: "start", name: "Evento inicial" },
    EVF: { kind: "end", name: "Evento final" },
    TS: { kind: "service", name: "Tarea de servicio (llamado a un API)" },
    TU: { kind: "user", name: "Tarea humana (espera al usuario)" },
    COD: { kind: "split", name: "Compuerta divergente (se tomó un camino)" },
    COC: { kind: "join", name: "Compuerta convergente" },
    SP: { kind: "subprocess", name: "Sub Proceso" }
};

const BPM_LAYOUT = {
    laneLabelWidth: 200,
    stepGap: 250,          // Ampliado para las nuevas cajas de 180px
    laneHeight: 180,       // Más alto para acomodar el texto debajo de rombos y círculos
    topPadding: 20,
    rightPadding: 110,
};

const BPM_STATE_TEXT = {
    done: "Concluido",
    waiting: "En espera",
    error: "Con error",
    recovered: "Con error de API (Continuó)",
    simulated: "Simulado (Saltado)"
};

const bpm = {
    requestId: 0,        // descarta búsquedas viejas
    panelRequestId: 0,   // descarta paneles viejos
    status: "idle",      // idle | loading | done | error
    error: "",
    query: "",
    sessionId: "",
    messages: [],        // mensajes webhook de la sesión
    processes: [],       // [{ role, instanceId, name, steps, nodes }]
    notes: [],
    scale: 1,            // Nivel de zoom actual
    resubmitOriginalJson: "", // Respaldo para botón "Restaurar original"
};


/* ==========================================================
   2. CLASIFICACIÓN DE PASOS Y CORRELACIÓN
   ========================================================== */
const bpmNorm = (text) => String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const isSessionId = (text) => /^[0-9a-f]{24}$/i.test(text);
const shortId = (id) => (id ? id.slice(0, 8) + "…" : "—");

/** Valor de un campo "extra" del mensaje webhook (por ejemplo stepId o pntFront). */
function bpmMessageField(message, key) {
    const found = message.extra.find(([name]) => name === key);
    return found ? found[1] : "";
}

/** "TU.Capturar INE" -> { prefix: "TU", kind: "user", title: "Capturar INE", ... } */
function bpmClassify(step) {
    const label = String(step.label || step.stepId || "").trim();
    let prefix = "";
    let title = label;

    const match = label.match(/^([A-Z]{2,4})([._])(.*)/i);
    if (match) {
        const foundPrefix = match[1].toUpperCase();
        const separator = match[2];

        // Si empieza con SP, DEBE llevar guion bajo para ser subproceso.
        if (foundPrefix === "SP" && separator === ".") {
            prefix = "";
            title = label;
        } else {
            prefix = foundPrefix;
            title = match[3].trim();
        }
    }

    const info = BPM_TYPES[prefix] || { kind: "task", name: "Tarea" };
    return { prefix, kind: info.kind, typeName: info.name, title: title || step.stepId };
}

/**
 * Llamadas de negocio (API business) que probablemente ejecutó una tarea de servicio.
 */
function bpmFindCalls(title, process) {
    const records = [...state.records.values()];
    let candidates = records.filter((r) => r.processInstanceId === process.instanceId);
    if (!candidates.length && bpm.sessionId) candidates = records.filter((r) => r.sessionId === bpm.sessionId);

    const key = bpmNorm(title);
    const matched = key.length < 3 ? [] : candidates.filter((call) => {
        const haystack = bpmNorm(call.operation + call.buildingBlock + call.api);
        const block = bpmNorm(call.buildingBlock);
        return haystack.includes(key) || (block.length > 3 && key.includes(block));
    });
    return { matched, all: candidates };
}

/** Correlación exacta por processInstanceId Y stepId */
function bpmFindCallsForStep(stepId, process) {
    const records = [...state.records.values()];
    const matched = records.filter((r) =>
        r.processInstanceId === process.instanceId &&
        r.stepId === stepId
    );
    return { matched, all: records.filter((r) => r.processInstanceId === process.instanceId) };
}

/** Regla explícita: ignorar el estado de pasos que inicien con INT. (ej. INT.Correlación) */
function bpmShouldIgnoreState(step) {
    const rawLabel = String(step.label || step.stepId || "").trim();
    return /^INT\./i.test(rawLabel);
}

/** Convierte los pasos del API en nodos del diagrama con su estado (done | waiting | error). */
function bpmBuildNodes(process) {
    const totalSteps = process.steps.length;

    process.nodes = process.steps.map((step, index) => {
        const type = bpmClassify(step);
        const ignoreState = bpmShouldIgnoreState(step);
        const calls = type.kind === "service" ? bpmFindCallsForStep(step.stepId, process) : { matched: [], all: [] };

        const stepClass = stepStatusClass(step); // "bad" | "ok" | "warn" | "info"
        const stepFailed = stepClass === "bad";

        const has400Error = calls.matched.some((call) => call.status === 400);
        const apiErrors = calls.matched.filter((call) => call.status >= 400);

        const errors = [];
        if (stepFailed) errors.push(`Estado del paso: ${step.statusText || step.status}`);
        apiErrors.forEach((call) => errors.push(`${apiName(call)} respondió HTTP ${call.status}`));

        const hasSubsequentSteps = index < totalSteps - 1;
        const stepConcluded = stepClass === "ok";

        let nodeState = "done";
        if (ignoreState) {
            nodeState = "done";
        } else if (step.simulation) {
            nodeState = "simulated";
        } else if (has400Error || (stepFailed && !hasSubsequentSteps)) {
            nodeState = "error";
        } else if (errors.length > 0) {
            nodeState = (stepConcluded || hasSubsequentSteps) ? "recovered" : "error";
        } else if (stepClass === "warn") {
            nodeState = "waiting";
        }

        return { index, step, type, calls, errors, state: nodeState, ignoreState };
    });
}

/** Mensajes webhook de la instancia; exact = los que coinciden con el stepId del paso. */
function bpmMessagesFor(node, process) {
    const all = bpm.messages.filter((m) =>
        m.processInstanceId === process.instanceId || m.customProcessInstanceId === process.instanceId);
    const exact = all.filter((m) => bpmMessageField(m, "stepId") === node.step.stepId);
    return { exact, all };
}


/* ==========================================================
   3. BÚSQUEDA
   ========================================================== */

/** Devuelve la fecha de hoy en formato YYYYMMDD (hora local) */
function bpmGetTodayApiDate() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

/** Extrae YYYYMMDD de un texto como "2026-11-22 18:49:22.325 UTC" o "22/11/2026..." */
function bpmExtractApiDate(dateText) {
    const str = String(dateText || "").trim();
    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;
    const latamMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (latamMatch) return `${latamMatch[3]}${latamMatch[2]}${latamMatch[1]}`;
    return "";
}

/** Sesión de una instancia: busca en memoria y, si no está, consulta /getInstanceList y el log /business del día */
async function bpmFindSession(instanceId, hintDateStr = "") {
    let resolvedSessionId = "";
    let resolvedApiDate = bpmExtractApiDate(hintDateStr);
    const todayApiDate = bpmGetTodayApiDate();

    if (!resolvedApiDate || resolvedApiDate === todayApiDate || resolvedApiDate === state.historyDate) {
        for (const record of state.records.values()) {
            if (record.processInstanceId === instanceId && record.sessionId) {
                return { sessionId: record.sessionId, dateStr: resolvedApiDate, noLogsFound: false };
            }
        }
        const message = state.webhook.messages.find((m) =>
            m.processInstanceId === instanceId || m.customProcessInstanceId === instanceId);
        if (message && message.sessionId) {
            return { sessionId: message.sessionId, dateStr: resolvedApiDate, noLogsFound: false };
        }
    }

    try {
        const url = new URL(currentEnvironment().host + "/rad/endpoints:api/getInstanceList");
        url.searchParams.append("processInstanceId", instanceId);
        const data = await fetchJson(url.toString(), { auth: true });

        let body = data?.response ?? data;
        if (typeof body === "string") {
            try { body = JSON.parse(body); } catch (e) { body = {}; }
        }
        const instances = body?.instances || body?.results || data?.instances || data?.results || [];
        const match = instances.find((i) => (i.INSTANCEID || i.instanceId) === instanceId) || instances[0];

        if (match) {
            const customId = String(match.CUSTOMID || match.customId || "").trim();
            const extractedDate = bpmExtractApiDate(match.AUDITTIMESTRING || match.STARTTIMESTRING);
            if (extractedDate) {
                resolvedApiDate = extractedDate;
            }
            if (customId && customId !== instanceId) {
                resolvedSessionId = customId;
            }
        }
    } catch (e) {
        console.warn("No se pudo resolver la sesión desde getInstanceList:", e);
    }

    const isPastDate = resolvedApiDate && resolvedApiDate < todayApiDate;
    const effectiveFromDate = isPastDate ? resolvedApiDate : (state.historyDate || "");

    let noLogsFound = false;
    if (!resolvedSessionId) {
        const loadedItemsCount = await bpmEnsureBusinessRecords("", effectiveFromDate);

        for (const record of state.records.values()) {
            if (record.processInstanceId === instanceId && record.sessionId) {
                resolvedSessionId = record.sessionId;
                break;
            }
        }

        if (!resolvedSessionId && !state.demoMode) {
            const candidateSessions = [...new Set([...state.records.values()].map((r) => r.sessionId).filter(Boolean))].reverse();

            if (candidateSessions.length === 0 && loadedItemsCount === 0 && effectiveFromDate) {
                noLogsFound = true;
            } else {
                const prevHistoryDate = state.historyDate;
                if (effectiveFromDate) state.historyDate = effectiveFromDate;

                try {
                    for (let i = 0; i < candidateSessions.length && !resolvedSessionId; i += 5) {
                        const batch = candidateSessions.slice(i, i + 5);
                        await Promise.all(batch.map(async (sessId) => {
                            if (resolvedSessionId) return;
                            try {
                                const rawMsgs = await getWebhookMessages(sessId);
                                const msgs = rawMsgs.map(normalizeWebhookMessage);
                                if (msgs.some((m) => m.customProcessInstanceId === instanceId || m.processInstanceId === instanceId)) {
                                    resolvedSessionId = sessId;
                                    bpm.messages = msgs;
                                }
                            } catch (err) { /* ignorar */ }
                        }));
                    }
                } finally {
                    state.historyDate = prevHistoryDate;
                }
            }
        }
    }

    return { sessionId: resolvedSessionId, dateStr: effectiveFromDate, noLogsFound };
}

/**
 * Arma la lista de procesos a dibujar:
 *   customProcessInstanceId -> proceso PADRE (end-to-end)
 *   processInstanceId       -> procesos HIJO (SP_...)
 */
function bpmBuildProcessList(query, messages) {
    const target = messages.find((m) => m.processInstanceId === query || m.customProcessInstanceId === query);
    let parentId = "";
    if (isSessionId(query)) parentId = messages.find((m) => m.customProcessInstanceId)?.customProcessInstanceId || "";
    else if (target) parentId = target.customProcessInstanceId;

    const children = new Map();
    for (const m of messages) {
        if (!m.processInstanceId) continue;

        if (!parentId || m.customProcessInstanceId === parentId) {
            if (m.processName) {
                children.set(m.processInstanceId, m.processName);
            } else if (!children.has(m.processInstanceId)) {
                children.set(m.processInstanceId, "Proceso hijo");
            }
        }
    }

    const list = [];
    if (parentId) list.push({ role: "parent", instanceId: parentId, name: "Proceso padre" });
    for (const [instanceId, name] of children) list.push({ role: "child", instanceId, name });
    if (!isSessionId(query) && !list.some((p) => p.instanceId === query)) {
        list.push({ role: "unknown", instanceId: query, name: "Proceso consultado" });
    }
    return list;
}

/** Carga el log /business completo del día (sin lastOffset cuando es histórico) */
async function bpmEnsureBusinessRecords(sessionId, fromDateStr) {
    if (state.demoMode) return 0;

    if (sessionId && !fromDateStr) {
        const hasSessionRecords = [...state.records.values()].some((r) => r.sessionId === sessionId);
        if (hasSessionRecords) return 1;
    }

    try {
        let url = state.baseUrl + CONFIG.endpoints.business;
        if (fromDateStr) {
            url += "&fromDate=" + encodeURIComponent(fromDateStr);
        } else {
            url += "&lastOffset=0";
        }
        const data = await fetchJson(url, { auth: CONFIG.auth.business });
        const items = data.Items || data.items || data.results || [];
        addRecords(items);
        return Array.isArray(items) ? items.length : 0;
    } catch (e) {
        console.warn("No se pudieron precargar las transacciones de negocio:", e);
        return 0;
    }
}

async function searchBpm(queryText, hintDateStr = "") {
    const query = String(queryText ?? $("#inputBpmQuery").value).trim();
    if (!query) return;
    $("#inputBpmQuery").value = query;

    const requestId = ++bpm.requestId;
    Object.assign(bpm, { status: "loading", query, error: "", messages: [], processes: [], notes: [], sessionId: "", scale: 1 });
    updateZoomUI();
    renderBpm();

    try {
        let effectiveFromDate = state.historyDate || "";
        let noLogsFound = false;

        if (isSessionId(query)) {
            bpm.sessionId = query;
            const parsedHint = bpmExtractApiDate(hintDateStr);
            if (parsedHint && parsedHint < bpmGetTodayApiDate()) {
                effectiveFromDate = parsedHint;
            }
        } else {
            const found = await bpmFindSession(query, hintDateStr);
            bpm.sessionId = found.sessionId;
            if (found.dateStr) effectiveFromDate = found.dateStr;
            noLogsFound = found.noLogsFound;
        }
        if (requestId !== bpm.requestId) return;

        if (bpm.sessionId) {
            const prevHistoryDate = state.historyDate;
            if (effectiveFromDate) state.historyDate = effectiveFromDate;

            try {
                const tasks = [
                    loadResponses(bpm.sessionId, Boolean(effectiveFromDate)).catch(() => {}),
                    bpmEnsureBusinessRecords(bpm.sessionId, effectiveFromDate)
                ];
                if (!bpm.messages.length) {
                    tasks.push(
                        getWebhookMessages(bpm.sessionId)
                            .then((msgs) => { bpm.messages = msgs.map(normalizeWebhookMessage); })
                            .catch((err) => { bpm.notes.push("No se pudo consultar webHookMessage: " + err.message); })
                    );
                }
                await Promise.all(tasks);

                if (!bpm.messages.length && effectiveFromDate) {
                    bpm.notes.push(`No se encontraron registros en los logs (webHookMessage / business / searchResponses) para la fecha ${effectiveFromDate}.`);
                }
            } finally {
                state.historyDate = prevHistoryDate;
            }
        } else if (!isSessionId(query)) {
            if (noLogsFound || effectiveFromDate) {
                bpm.notes.push(`No se encontraron datos en los archivos log (business / webHookMessage / searchResponses) para la fecha ${effectiveFromDate}. Se muestra únicamente la estructura obtenida del motor.`);
            } else {
                bpm.notes.push("No se encontró un sessionDialogueIdentification asociado a esta instancia. Se dibuja únicamente el proceso consultado.");
            }
        }
        if (requestId !== bpm.requestId) return;

        const processes = bpmBuildProcessList(query, bpm.messages);
        if (!processes.length) throw new Error("No hay procesos asociados a esa sesión en webHookMessage");

        await Promise.all(processes.map(async (process) => {
            try {
                process.data = await getInstanceSteps(process.instanceId);
                process.steps = extractInstanceSteps(process.data);

                if (process.role === "parent" && process.steps.length > 0) {
                    const fpStep = process.steps.find(s => s.label && s.label.trim().toUpperCase().startsWith("FP_"));
                    if (fpStep) {
                        process.displayName = fpStep.label.trim();
                        process.steps = process.steps.filter(s => s !== fpStep);
                    } else {
                        process.displayName = process.steps[process.steps.length - 1].label.trim();
                    }
                }

                if (process.role !== "parent" && process.steps.length > 0) {
                    const cleanProcName = bpmNorm(process.name);
                    process.steps = process.steps.filter(s =>
                        !(!s.stepId && bpmNorm(s.label) === cleanProcName)
                    );
                }
            } catch (error) {
                process.steps = [];
                bpm.notes.push(`findStepProcesess (${shortId(process.instanceId)}): ${error.message}`);
            }
        }));
        if (requestId !== bpm.requestId) return;

        processes.forEach(bpmBuildNodes);
        const startOf = (p) => p.steps[0]?.timestamp ?? Infinity;
        processes.sort((a, b) => (a.role === "parent" ? -1 : b.role === "parent" ? 1 : startOf(a) - startOf(b)));
        bpm.processes = processes;
        bpm.status = "done";
    } catch (error) {
        if (requestId !== bpm.requestId) return;
        bpm.status = "error";
        bpm.error = error.name === "AbortError" ? "tiempo agotado" : error.message;
    }
    renderBpm();
}


/* ==========================================================
   4. DISEÑO
   ========================================================== */

/** Media anchura / altura de cada figura (para unir las flechas con el borde). */
function bpmShape(node) {
    const kind = node.type.kind;
    if (kind === "start" || kind === "end") return { w: 22, h: 22 };
    if (kind === "split" || kind === "join") return { w: 32, h: 32 };
    return { w: 90, h: 36 }; // Cajas: Ancho 180, Alto 72
}

/**
 * Un proceso por carril. Los hijos se alinean debajo del paso del padre que los invocó.
 */
function bpmLayout(processes) {
    const L = BPM_LAYOUT;
    let width = 0;

    processes.forEach((process, laneIndex) => {
        process.laneIndex = laneIndex;
        process.top = L.topPadding + laneIndex * L.laneHeight;
        process.cy = process.top + L.laneHeight / 2 - 6;
        process.link = null;

        let startX = L.laneLabelWidth + 100;

        if (laneIndex > 0 && process.nodes.length) {
            const childClean = bpmNorm(process.name.replace(/^(SP[._]|subproceso\s*)/i, ""));
            let callerNodeIndex = -1;
            let callerProcess = null;

            const parentProcess = processes.find(p => p.role === "parent") || processes[0];
            if (childClean && parentProcess) {
                callerNodeIndex = parentProcess.nodes.findIndex(n => {
                    const parentClean = bpmNorm(n.type.title.replace(/^SP[._]/i, ""));
                    return parentClean && (parentClean.includes(childClean) || childClean.includes(parentClean));
                });
                if (callerNodeIndex !== -1) {
                    callerProcess = parentProcess;
                }
            }

            if (!callerProcess && childClean) {
                for (let i = laneIndex - 1; i >= 1; i--) {
                    callerNodeIndex = processes[i].nodes.findIndex(n => {
                        if (n.type.kind !== "subprocess") return false;
                        const upperClean = bpmNorm(n.type.title.replace(/^SP[._]/i, ""));
                        return upperClean && (upperClean.includes(childClean) || childClean.includes(upperClean));
                    });
                    if (callerNodeIndex !== -1) {
                        callerProcess = processes[i];
                        break;
                    }
                }
            }

            if (!callerProcess && parentProcess) {
                const firstTime = process.steps[0].timestamp;
                let minDiff = Infinity;
                let closestBefore = -1;

                parentProcess.nodes.forEach((node, idx) => {
                    if (node.step.timestamp <= firstTime) {
                        const diff = firstTime - node.step.timestamp;
                        if (diff < minDiff) {
                            minDiff = diff;
                            closestBefore = idx;
                        }
                    }
                });

                if (closestBefore !== -1) {
                    callerProcess = parentProcess;
                    callerNodeIndex = closestBefore;
                }
            }

            if (callerProcess && callerNodeIndex !== -1) {
                process.link = { callerProcess, callerNodeIndex };
                startX = callerProcess.nodes[callerNodeIndex].x;
            }
        }

        process.nodes.forEach((node, i) => {
            node.laneIndex = laneIndex;
            node.x = startX + i * L.stepGap;
            node.y = process.cy;
        });
        width = Math.max(width, startX + process.nodes.length * L.stepGap);
    });

    return { width: width + L.rightPadding, height: L.topPadding * 2 + processes.length * L.laneHeight };
}


/* ==========================================================
   5. DIBUJO SVG (con acción Reenviar en Hover)
   ========================================================== */

/** Parte un texto en líneas de máximo "max" caracteres. */
function bpmWrap(text, max = 22, maxLines = 3) {
    const lines = [""];
    for (const word of String(text).split(/\s+/)) {
        const current = lines[lines.length - 1];
        const joined = (current + " " + word).trim();

        if (joined.length <= max) {
            lines[lines.length - 1] = joined;
        } else if (lines.length < maxLines) {
            lines.push(word);
        } else {
            if (current === "") lines[lines.length - 1] = word;
            break;
        }
    }
    const cut = (line) => (line.length > max + 2 ? line.slice(0, max - 1) + "…" : line);
    const result = lines.map(cut).filter(l => l);
    if (String(text).length > result.join(" ").length + 2 && result.length > 0) {
        result[result.length - 1] = cut(result[result.length - 1] + "…");
    }
    return result.length ? result : [""];
}

const BPM_ICONS = {
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>',
    service: '<circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="12" r="7"/>'
        + '<path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
    task: '<rect x="4" y="5" width="16" height="14" rx="2"/>',
    subprocess: '<rect x="3" y="3" width="18" height="18" rx="3" stroke-width="2"/><path d="M12 8v8M8 12h8" stroke-width="2"/>',
};

/**
 * Determina si un nodo puede reenviarse (tiene un processInstanceId HIJO válido).
 * - Si el carril NO es "parent" -> usa su propio process.instanceId (instancia hija).
 * - Si el carril ES "parent" pero el nodo es un subproceso (SP_) -> resuelve la instancia hija invocada.
 * - Si el carril ES "parent" y es un nodo propio del padre -> devuelve null para NO enviar nunca el padre.
 */
function bpmResolveChildTarget(laneIndex, stepIndex) {
    const process = bpm.processes[laneIndex];
    const node = process?.nodes[stepIndex];
    if (!process || !node) return null;

    // Caso 1: Estamos en un carril hijo (Building Block / ANIDADO) o proceso individual consultado
    if (process.role !== "parent") {
        // Verificar que no sea accidentalmente el customProcessInstanceId padre
        const isKnownParent = bpm.messages.some((m) =>
            m.customProcessInstanceId &&
            m.customProcessInstanceId === process.instanceId &&
            m.processInstanceId &&
            m.processInstanceId !== process.instanceId
        );
        if (isKnownParent) return null;

        return {
            childProcess: process,
            targetNode: node,
            processInstanceId: process.instanceId,
            stepId: node.step.stepId,
            stepName: node.step.label || node.type.title || node.step.stepId,
        };
    }

    // Caso 2: Estamos en el carril PADRE sobre un nodo Subproceso (SP_...) -> resolver instancia hija
    if (node.type.kind === "subprocess") {
        const childClean = bpmNorm(node.type.title.replace(/^SP[._]/i, ""));
        const childProc = bpm.processes.find((p) =>
            p.role !== "parent" && childClean && bpmNorm(p.name).includes(childClean)
        );
        if (childProc) {
            // Tomamos el paso con error, en espera o el último paso ejecutado del hijo
            const targetChildNode =
                childProc.nodes.find((n) => n.state === "error") ||
                childProc.nodes.find((n) => n.state === "waiting") ||
                childProc.nodes[childProc.nodes.length - 1] ||
                node;

            return {
                childProcess: childProc,
                targetNode: targetChildNode,
                processInstanceId: childProc.instanceId,
                stepId: targetChildNode.step.stepId,
                stepName: targetChildNode.step.label || targetChildNode.type.title || targetChildNode.step.stepId,
            };
        }
    }

    return null;
}

function bpmNodeSvg(node) {
    const { kind, typeName, title } = node.type;
    const label = `${typeName}: ${title} · ${node.step.stepId} · ${BPM_STATE_TEXT[node.state]}`;
    const shape = bpmShape(node);
    let body = "";

    if (kind === "start" || kind === "end") {
        body = `<circle class="shape" r="22"/>${kind === "end" ? '<circle class="inner" r="10"/>' : ""}`
            + bpmLabelBelow(title, 22, node);
    } else if (kind === "split" || kind === "join") {
        body = `<polygon class="shape" points="0,-32 32,0 0,32 -32,0"/>`
            + bpmLabelBelow(title, 32, node);
    } else {
        const lines = bpmWrap(title, 22, 3);
        const clipId = `clip-${node.step.stepId}-${node.index}`;

        body = `<clipPath id="${clipId}"><rect x="-90" y="-36" width="180" height="72" rx="14"/></clipPath>`
            + `<rect class="shape" x="-90" y="-36" width="180" height="72" rx="14"/>`
            + `<rect class="accent" x="-90" y="-36" width="8" height="72" clip-path="url(#${clipId})"/>`
            + `<g class="icon" transform="translate(-78,-27) scale(0.85)">${BPM_ICONS[kind] || BPM_ICONS.task}</g>`
            + lines.map((line, i) => `<text class="node-title" x="-42" y="${-10 + i * 15}">${escapeHtml(line)}</text>`).join("")
            + `<text class="node-id" x="-77" y="30">${escapeHtml(node.step.stepId)}</text>`
            + `<text class="node-sub" x="82" y="30" text-anchor="end">${escapeHtml(node.step.statusText)}</text>`;
    }

    // Insignia roja cuando el paso falló
    if (node.state === "error") {
        body += `<g class="err-badge" transform="translate(${shape.w - 2},${-shape.h + 2})">`
            + `<circle r="9"/><path d="M-3.5,-3.5 L3.5,3.5 M3.5,-3.5 L-3.5,3.5"/></g>`;
    }

    // Insignia de iteración (Loop)
    const iterCount = node.step._iterationCount || parseInt(node.step.stepIteration) || 1;
    if (iterCount > 1) {
        body += `<g class="iter-badge" transform="translate(0, ${-shape.h})">`
            + `<rect x="-26" y="-12" width="52" height="24" rx="12" fill="#E8ECFD" stroke="#4F6BED" stroke-width="1.5"/>`
            + `<text x="0" y="4" font-size="11" font-weight="800" fill="#4F6BED" text-anchor="middle">↺ x${iterCount}</text>`
            + `</g>`;
    }

    // Botón flotante SVG de Resubmit (aparece al hacer hover sobre el elemento del modelo)
    const process = bpm.processes[node.laneIndex];
    const isParentOnlyNode = process && process.role === "parent" && kind !== "subprocess";
    if (!isParentOnlyNode && node.step.stepId) {
        // Puente invisible + píldora de acción "↻ Reenviar" arriba del elemento
        const btnY = -shape.h - (iterCount > 1 ? 26 : 16);
        body += `<g class="bpm-hover-resubmit" data-resubmit-node="${node.laneIndex}:${node.index}" transform="translate(0, ${btnY})">`
            + `<rect x="-48" y="-14" width="96" height="32" fill="transparent"/>`
            + `<rect class="resubmit-pill-bg" x="-44" y="-12" width="88" height="24" rx="12"/>`
            + `<text class="resubmit-pill-text" x="0" y="4" text-anchor="middle">↻ Reenviar</text>`
            + `</g>`;
    }

    return `<g class="bpm-node kind-${kind} is-${node.state}" transform="translate(${node.x},${node.y})" `
        + `data-lane="${node.laneIndex}" data-step="${node.index}" tabindex="0" role="button" `
        + `data-bpm-type="${escapeHtml(typeName)}" data-bpm-title="${escapeHtml(title)}" `
        + `data-bpm-id="${escapeHtml(node.step.stepId)}" data-bpm-status="${BPM_STATE_TEXT[node.state] || node.state}" `
        + `aria-label="${escapeHtml(label)}">`
        + `${body}</g>`;
}

/** Texto centrado debajo de eventos y compuertas. */
function bpmLabelBelow(title, offset, node) {
    const lines = bpmWrap(title, 24, 3);
    let html = lines.map((line, i) =>
        `<text class="node-title label-below" y="${offset + 18 + i * 14}" text-anchor="middle">${escapeHtml(line)}</text>`
    ).join("");

    const subY = offset + 18 + lines.length * 14;
    html += `<text class="node-id label-below" y="${subY}" text-anchor="middle">${escapeHtml(node.step.stepId)} · ${escapeHtml(node.step.statusText)}</text>`;
    return html;
}

function bpmCross(x, y) {
    return `<g class="err-badge" transform="translate(${x},${y})"><circle r="9"/><path d="M-3.5,-3.5 L3.5,3.5 M3.5,-3.5 L-3.5,3.5"/></g>`;
}

/** Flechas entre pasos consecutivos (rojas y cortadas si el paso falló). */
function bpmEdgesSvg(process) {
    let svg = "";
    process.nodes.forEach((node, i) => {
        const next = process.nodes[i + 1];
        const from = node.x + bpmShape(node).w;
        const y = node.y;

        if (next) {
            const to = next.x - bpmShape(next).w - 2;
            const broken = node.state === "error";
            svg += `<line class="bpm-edge${broken ? " broken" : ""}" x1="${from}" y1="${y}" x2="${to}" y2="${y}" `
                + `marker-end="url(#${broken ? "arrowRed" : "arrow"})"/>`;
            if (broken) svg += bpmCross((from + to) / 2, y);
        } else if (node.state === "error") {
            svg += `<line class="bpm-edge broken" x1="${from}" y1="${y}" x2="${from + 46}" y2="${y}"/>`
                + bpmCross(from + 46, y)
                + `<text class="node-sub broken-text" x="${from + 46}" y="${y - 18}" text-anchor="middle">proceso roto</text>`;
        } else if (node.state === "waiting") {
            svg += `<line class="bpm-edge pending" x1="${from}" y1="${y}" x2="${from + 50}" y2="${y}"/>`
                + `<text class="node-sub" x="${from + 25}" y="${y - 10}" text-anchor="middle">esperando</text>`;
        }
    });
    return svg;
}

function bpmLaneSvg(process, width, allProcesses) {
    const L = BPM_LAYOUT;
    let roleText = { parent: "END-TO-END", child: "Building Block", unknown: "PROCESO" }[process.role];
    if (process.role === "child" && process.link && process.link.callerProcess.role !== "parent") {
        roleText = "ANIDADO";
    }
    const activeNodes = process.nodes.filter((n) => !n.ignoreState);
    const failed = activeNodes.some((n) => n.state === "error");
    const waiting = activeNodes.some((n) => n.state === "waiting");
    const hasWarnings = activeNodes.some((n) => n.state === "recovered");

    const stateText = failed
        ? "Roto"
        : waiting
            ? "En espera"
            : hasWarnings
                ? "Con alertas"
                : process.nodes.length ? "Completo" : "Sin pasos";
    let bgHeight = L.laneHeight - 8;
    let isParentWrap = process.role === "parent" && allProcesses.length > 1;
    if (isParentWrap) {
        bgHeight = (allProcesses.length * L.laneHeight) - 8;
    }

    let bgSvg = `<rect class="lane-bg ${process.role} ${isParentWrap ? 'is-parent-wrap' : ''}" x="4" y="${process.top + 4}" width="${width - 8}" height="${bgHeight}" rx="16" />`;
    bgSvg += bpmEdgesSvg(process);
    if (!process.nodes.length) {
        bgSvg += `<text class="node-sub" x="${L.laneLabelWidth + 40}" y="${process.cy}">Sin pasos registrados para esta instancia</text>`;
    }

    let nodesSvg = process.nodes.map(bpmNodeSvg).join("");

    const safeName = process.displayName || process.name || "Proceso sin nombre";
    const displayName = escapeHtml(safeName.length > 25 ? safeName.slice(0, 24) + "…" : safeName);

    let headerSvg = `<g style="cursor:pointer;" data-scroll-to-lane="${process.laneIndex}">`
        + `<rect class="lane-head ${failed ? "is-error" : ""}" x="14" y="${process.top + 16}" width="${L.laneLabelWidth - 24}" height="${L.laneHeight - 32}" rx="12"/>`
        + `<text class="lane-role" x="28" y="${process.top + 44}">${roleText}</text>`
        + `<text class="lane-name" x="28" y="${process.top + 66}">${displayName}</text>`
        + `<text class="node-id" x="28" y="${process.top + 84}">${escapeHtml(shortId(process.instanceId))}</text>`
        + `<text class="node-sub" x="28" y="${process.top + 104}">${process.nodes.length} pasos · ${stateText}</text>`
        + `</g>`;

    return { bg: bgSvg, nodes: nodesSvg, header: headerSvg };
}

function bpmDiagramSvg(processes) {
    const { width, height } = bpmLayout(processes);
    const marker = (id, color) => `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="${color}"/></marker>`;

    const links = processes.filter((p) => p.link && p.nodes.length).map((child) => {
        const caller = child.link.callerProcess.nodes[child.link.callerNodeIndex];
        const first = child.nodes[0];

        const startY = caller.y + bpmShape(caller).h;
        const endY = first.y - bpmShape(first).h - 4;
        const midY = startY + 24;

        const path = `M${caller.x},${startY} V${midY} H${first.x} V${endY}`;

        return `<path class="bpm-link" d="${path}" marker-end="url(#arrowLink)"/>`
            + `<text class="node-sub link-text" x="${first.x + 6}" y="${midY + 4}">invoca</text>`;
    }).join("");

    const renderedLanes = processes.map((p) => bpmLaneSvg(p, width, processes));
    const bgs = renderedLanes.map(l => l.bg).join("");
    const nodes = renderedLanes.map(l => l.nodes).join("");
    const laneHeaders = renderedLanes.map(l => l.header).join("");

    const glassWidth = BPM_LAYOUT.laneLabelWidth + 10;

    const clickZones = processes.map((p, index) => {
        const yTop = p.top + 16;
        const hZone = BPM_LAYOUT.laneHeight - 32;
        return `<rect x="0" y="${yTop}" width="${glassWidth}" height="${hZone}"
                 fill="transparent" style="cursor:pointer;"
                 data-scroll-to-lane="${index}"
                 data-custom-tooltip="Clic para ir a la actividad más reciente">
                </rect>`;
    }).join("");

    const glassPanel = `<g class="lane-sticky-header">`
        + `<foreignObject x="0" y="0" width="${glassWidth}" height="${height}" style="pointer-events:none;">`
        + `<div xmlns="http://www.w3.org/1999/xhtml" class="bpm-glass-panel"></div>`
        + `</foreignObject>`
        + laneHeaders
        + clickZones
        + `</g>`;

    return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Diagrama BPM" style="transform-origin: top left;">`
        + `<defs>${marker("arrow", "#98A6BD")}${marker("arrowRed", "#EF5B5B")}${marker("arrowLink", "#4F6BED")}</defs>`
        + bgs + links + nodes + glassPanel + `</svg>`;
}

function updateStickyHeaders() {
    const diagram = $("#bpmDiagram");
    if (!diagram) return;

    const currentScroll = diagram.scrollLeft / bpm.scale;
    const safeScroll = Math.max(0, currentScroll);

    $$(".lane-sticky-header").forEach(header => {
        header.style.transform = `translateX(${safeScroll}px)`;
    });
}


/* ==========================================================
   6. RESUMEN Y RENDER
   ========================================================== */
function bpmOverall(nodes) {
    const evaluatedNodes = nodes.filter((n) => !n.ignoreState);

    if (evaluatedNodes.some((n) => n.state === "error")) return { text: "Con error", css: "kpi-bad" };
    if (evaluatedNodes.some((n) => n.state === "waiting")) return { text: "En espera", css: "kpi-warn" };
    if (evaluatedNodes.some((n) => n.type.kind === "end")) return { text: "Completado", css: "kpi-ok" };
    return { text: "En ejecución", css: "kpi-sky" };
}

function bpmFormatDuration(ms) {
    if (!ms || ms <= 0) return "0.00 s";
    const totalSeconds = ms / 1000;

    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(2)} s`;
    }

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);

    if (hours > 0) {
        return `${hours} h ${minutes} min ${seconds} s`;
    }
    return `${minutes} min ${seconds} s`;
}

function bpmSummaryHtml() {
    const nodes = bpm.processes.flatMap((p) => p.nodes);
    const times = nodes.map((n) => n.step.timestamp).filter(Boolean);
    const duration = times.length ? Math.max(...times) - Math.min(...times) : 0;
    const overall = bpmOverall(nodes);
    const failed = nodes.find((n) => n.state === "error");
    const failedProcess = failed && bpm.processes[failed.laneIndex];
    const canResubmitFailed = failed && bpmResolveChildTarget(failed.laneIndex, failed.index);

    return `
        <div style="display: flex; justify-content: space-between; align-items: stretch; gap: 16px; margin-bottom: 16px;">
            <div class="grid kpi-grid" style="flex: 1; margin: 0;">
                <div class="card kpi kpi-brand"><small>Procesos</small><b>${bpm.processes.length}</b></div>
                <div class="card kpi kpi-violet"><small>Pasos</small><b>${nodes.length}</b></div>
                <div class="card kpi kpi-sky"><small>Duración</small><b>${bpmFormatDuration(duration)}</b></div>
                <div class="card kpi ${overall.css}"><small>Estado</small><b>${overall.text}</b></div>
            </div>
        </div>
        ${failed ? `<div class="bpm-alert"><b>Proceso roto</b> en <b>${escapeHtml(failed.step.stepId)}</b>
            · ${escapeHtml(failed.type.title)} (${escapeHtml(failedProcess.name)}).
            <button class="screen-link" data-bpm-open="${failed.laneIndex}:${failed.index}">Ver detalle</button>
            ${canResubmitFailed ? `<button class="btn-resubmit-inline" data-resubmit-node="${failed.laneIndex}:${failed.index}">↻ Reenviar paso</button>` : ""}
        </div>` : ""}
        ${bpm.notes.map((note) => `<p class="tab-hint">${escapeHtml(note)}</p>`).join("")}`;
}

function renderBpm() {
    const summary = $("#bpmSummary");
    const diagram = $("#bpmDiagram");
    summary.innerHTML = "";

    if (bpm.status === "idle") {
        diagram.innerHTML = '<div class="empty">Escribe un processInstanceId, customProcessInstanceId o sessionDialogueIdentification para dibujar el proceso.</div>';
    } else if (bpm.status === "loading") {
        diagram.innerHTML = Loader.spinner("Consultando findStepProcesess y webHookMessage...");
    } else if (bpm.status === "error") {
        diagram.innerHTML = `<p class="error-text">No se pudo dibujar el proceso: ${escapeHtml(bpm.error)}</p>`;
    } else {
        const svg = bpmDiagramSvg(bpm.processes);
        summary.innerHTML = bpmSummaryHtml();
        diagram.innerHTML = svg;
        diagram.scrollTo(0, 0);
        applyZoom();
    }
}


/* ==========================================================
   7. PANEL DE DETALLE DEL PASO (panel derecho)
   ========================================================== */
function bpmStepCard(node, process) {
    const s = node.step;
    const pill = { done: "ok", waiting: "warn", recovered: "warn", error: "bad", simulated: "teal" }[node.state] || "info";
    const iterText = s._iterationCount > 1 ? `Iteración ${s._iterationCount}` : `paso ${escapeHtml(s.stepIteration || "—")} · instancia ${escapeHtml(s.instanceIteration || "—")}`;
    const resubmitTarget = bpmResolveChildTarget(node.laneIndex, node.index);

    return `
        <div class="card result-card">
            ${resubmitTarget ? `
            <div class="drawer-card-actions">
                <button type="button" class="btn-webhook-cta" data-drawer-resubmit="${node.laneIndex}:${node.index}" title="Reconstruir TaskData canónico y reenviar este paso">
                    <span>↻ Reenviar paso (Resubmit)</span>
                </button>
            </div>` : ""}
            <dl class="details">
                <dt>Tipo</dt><dd>${escapeHtml(node.type.typeName)}${node.type.prefix ? ` (${escapeHtml(node.type.prefix)}.)` : ""}</dd>
                <dt>Estado</dt><dd><span class="pill ${pill}">${escapeHtml(s.statusText || BPM_STATE_TEXT[node.state])}</span></dd>
                <dt>stepId</dt><dd class="mono">${escapeHtml(s.stepId)}</dd>
                <dt>Hora</dt><dd>${escapeHtml(s.time)}</dd>
                <dt>Proceso</dt><dd>${escapeHtml(process.name)}</dd>
                <dt>instanceID</dt><dd class="mono">${escapeHtml(process.instanceId)}</dd>
                <dt>Sistema</dt><dd>${escapeHtml(s.systemText || s.system || "—")}</dd>
                <dt>Iteraciones</dt><dd>${iterText}</dd>
                <dt>Simulación</dt><dd>${s.simulation ? "<b>Sí (Saltado)</b>" : "No"}</dd>
                ${node.ignoreState ? `<dt>Regla de flujo</dt><dd><span class="pill info">Estado ignorado (INT.Correlación)</span></dd>` : ""}
                ${s.user ? `<dt>Usuario</dt><dd>${escapeHtml(s.user)}</dd>` : ""}
                ${s.role ? `<dt>Rol</dt><dd>${escapeHtml(s.role)}</dd>` : ""}
            </dl>
        </div>`;
}

/** Tarjeta de una pantalla del webHook (channelScreen / pntFront). */
function bpmScreenCard(message) {
    const pntFront = bpmMessageField(message, "pntFront");
    return `
        <div class="card result-card">
            <dl class="details">
                <dt>pntFront</dt><dd>${pntFront ? `<b>${escapeHtml(pntFront)}</b>` : "—"}</dd>
                <dt>channelScreen</dt><dd><span class="pill teal">${escapeHtml(message.channelScreen || "—")}</span></dd>
                <dt>exitCode</dt><dd>${message.exitCode !== "" ? `<span class="pill exit">${escapeHtml(message.exitCode)}</span>` : "—"}</dd>
                <dt>taskId</dt><dd class="mono">${escapeHtml(message.taskId || "—")}</dd>
                <dt>Proceso</dt><dd>${escapeHtml(message.processName || "—")}</dd>
                <dt>Hora</dt><dd>${escapeHtml(message.startTime || "—")}</dd>
            </dl>
        </div>`;
}

/** Tarjeta de una llamada de negocio con su respuesta (searchResponses, uuid = id). */
function bpmCallCard(call, response) {
    return `
        <div class="card result-card">
            <h3>${escapeHtml(apiName(call))}
                <span class="pill ${statusClass(call.status)}">${call.status}</span>
                <span class="pill info">${escapeHtml(call.method)}</span></h3>
            <dl class="details">
                <dt>API</dt><dd>${escapeHtml(call.api)}</dd>
                <dt>Building block</dt><dd>${escapeHtml(call.buildingBlock)}</dd>
                <dt>Duración</dt><dd>${formatDuration(call.durationMs)}</dd>
                <dt>id / uuid</dt><dd class="mono">${escapeHtml(call.id)}</dd>
            </dl>
            <h4 class="panel-title">Respuesta</h4>
            ${response ? formatInteractiveJsonPre(response.body) : '<div class="muted-text">Sin respuesta en searchResponses para este uuid.</div>'}
        </div>`;
}

async function bpmServiceBody(node) {
    const calls = node.calls.matched;
    let html = '<h4 class="panel-title">APIs ejecutadas en este paso y sus respuestas</h4>';

    if (!calls.length) {
        return html + '<div class="empty">No hay llamadas de negocio en memoria registradas para esta instancia y este stepId exacto.</div>';
    }

    const sessions = [...new Set(calls.map((c) => c.sessionId))];
    await Promise.all(sessions.map((id) => loadResponses(id).catch(() => [])));

    return html + calls.map((call) =>
        bpmCallCard(call, findCorrelatedResponse(call, state.responsesBySession.get(call.sessionId) || []))
    ).join("");
}

async function bpmUserTaskBody(node, process) {
    const { exact, all } = bpmMessagesFor(node, process);
    const list = (exact.length ? exact : all).slice(-4);
    let html = '<h4 class="panel-title">Pantalla del webHook (pntFront)</h4>';
    if (!list.length) return html + '<div class="empty">No hay mensajes webhook de esta instancia en memoria.</div>';
    if (!exact.length) html += '<p class="tab-hint">No se pudo asociar un mensaje exacto a este paso; se muestran los más recientes de la instancia.</p>';
    html += list.map(bpmScreenCard).join("");
    const withTask = [...list].reverse().find((m) => m.taskId);
    if (withTask) {
        html += `<h4 class="panel-title">Datos de la tarea (taskId ${escapeHtml(withTask.taskId)})</h4>`;
        try { html += buildTaskDataHtml(await getTaskData(withTask.taskId)); } catch (error) { html += `<p class="error-text">No se pudo consultar getTaskData: ${escapeHtml(error.message)}</p>`; }
    }
    return html;
}

function bpmInfoBody(node, process) {
    const next = process.nodes[node.index + 1];
    const text = { start: "Evento inicial: aquí arranca el proceso.", end: "Evento final: el proceso terminó en este punto.", split: "Compuerta divergente: el flujo evaluó una condición y tomó uno de los caminos.", join: "Compuerta convergente: los caminos se unen y el flujo continúa.", task: "Tarea del proceso." }[node.type.kind];
    return `<p class="tab-hint">${text}</p>` + (next && ["split", "join"].includes(node.type.kind) ? `<p><b>Camino tomado:</b> ${escapeHtml(next.step.stepId)} · ${escapeHtml(next.type.title)}</p>` : "");
}

async function openBpmStep(laneIndex, stepIndex) {
    const process = bpm.processes[laneIndex];
    const node = process?.nodes[stepIndex];
    if (!node) return;

    $$(".bpm-node.is-selected").forEach((el) => el.classList.remove("is-selected"));
    $(`.bpm-node[data-lane="${laneIndex}"][data-step="${stepIndex}"]`)?.classList.add("is-selected");

    const requestId = ++bpm.panelRequestId;
    const drawer = $("#drawer");
    const content = $("#drawerContent") || drawer;
    const kind = node.type.kind;

    if (kind === "subprocess") {
        const childClean = bpmNorm(node.type.title.replace(/^SP_/i, ""));
        let childProcess = bpm.processes.find(p => p.role !== "parent" && bpmNorm(p.name).includes(childClean));
        let childId = childProcess ? childProcess.instanceId : "";

        if (!childId && bpm.sessionId) {
            const possibleCall = [...state.records.values()].find(r =>
                r.sessionId === bpm.sessionId &&
                r.processInstanceId &&
                r.processInstanceId !== process.instanceId &&
                (bpmNorm(r.buildingBlock).includes(childClean) || bpmNorm(r.operation).includes(childClean))
            );
            if (possibleCall) {
                childId = possibleCall.processInstanceId;
            }
        }

        content.innerHTML = `
            <button class="btn" id="btnCloseDrawer">Cerrar</button>
            <h3 style="margin:16px 0">
                <span class="pill" style="background:#3F51B5; color:#FFF;">Subproceso</span>
                ${escapeHtml(node.type.title)}
            </h3>

            <div class="card result-card">
                <p class="tab-hint" style="margin-bottom:12px;">Este nodo delegó el control a un subproceso independiente.</p>
                <dl class="details">
                    <dt>stepId</dt><dd class="mono">${escapeHtml(node.step.stepId)}</dd>
                    <dt>Estado padre</dt><dd><span class="pill ${node.state === 'done' ? 'ok' : 'info'}">${escapeHtml(node.step.statusText || node.state)}</span></dd>
                    <dt>Hora de pase</dt><dd>${escapeHtml(node.step.time)}</dd>
                </dl>

                <hr style="border:0; border-top:1px solid var(--line); margin: 16px 0;">

                ${childId
                ? `<div style="background:#F4F7FC; padding:12px; border-radius:8px; border:1px dashed #8FA3ED;">
                           <small style="color:var(--muted); font-weight:600;">Instancia hija detectada en memoria:</small>
                           <div class="mono" style="margin:6px 0; word-break:break-all;">${escapeHtml(childId)}</div>
                           <button class="btn btn-solid mt" onclick="searchBpm('${escapeHtml(childId)}')">
                               Ver diagrama desde este subproceso
                           </button>
                       </div>`
                : `<div style="background:#FFF8E8; padding:12px; border-radius:8px; border:1px dashed #F5A524;">
                           <small style="color:#9A6200; font-weight:600;">No se encontró en memoria</small>
                           <p style="margin:6px 0 10px; font-size:13px; color:#9A6200;">
                               Este subproceso no reportó eventos ni llamadas de negocio con su nombre en esta sesión. Si conoces su <b>instanceID</b>, ingrésalo manualmente:
                           </p>
                           <div style="display:flex; gap:8px;">
                               <input type="text" id="inputManualSubprocessId" class="input" placeholder="Pega el instanceID..." style="flex:1; min-width:0; padding:6px; border:1px solid #F5A524; border-radius:4px;">
                               <button class="btn" style="background:#F5A524; color:#FFF; border:none; cursor:pointer;" onclick="const val = document.getElementById('inputManualSubprocessId').value.trim(); if(val) searchBpm(val);">
                                   Consultar
                               </button>
                           </div>
                       </div>`
            }
            </div>
            <details class="raw-json" style="margin-top: 16px;"><summary>Datos del paso original (JSON)</summary>
                ${formatInteractiveJsonPre(node.step)}
            </details>`;
        drawer.classList.add("open");
        $("#btnCloseDrawer").onclick = closeDetail;
        return;
    }

    content.innerHTML = `
        <button class="btn" id="btnCloseDrawer">Cerrar</button>
        <h3 style="margin:16px 0">${escapeHtml(node.type.title)}</h3>
        ${node.errors.length ? `<div class="bpm-alert"><b>Este paso falló</b><ul>${node.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul></div>` : ""}

        ${bpmStepCard(node, process)}
        <div id="bpmStepBody">${Loader.spinner("Consultando información…")}</div>

        <details class="raw-json" style="margin-top: 16px;"><summary>Datos del paso original (JSON)</summary>
            <pre>${escapeHtml(JSON.stringify(node.step, null, 2))}</pre>
        </details>`;

    drawer.classList.add("open");
    $("#btnCloseDrawer").onclick = closeDetail;

    try {
        const html = kind === "user" ? await bpmUserTaskBody(node, process) : kind === "service" ? await bpmServiceBody(node) : bpmInfoBody(node, process);
        if (requestId === bpm.panelRequestId) $("#bpmStepBody").innerHTML = html;
    } catch (error) {
        if (requestId === bpm.panelRequestId) $("#bpmStepBody").innerHTML = `<p class="error-text">${escapeHtml(error.message)}</p>`;
    }
}


/* ==========================================================
   7B. RESUBMIT STEP (Reconstrucción de TaskData canónico + Envío)
   ========================================================== */

/** Inyecta estilos y el <dialog> modal para editar el TaskData antes de reenviar */
function ensureResubmitDialogAndStyles() {
    if (!document.getElementById("bpmResubmitStyles")) {
        const style = document.createElement("style");
        style.id = "bpmResubmitStyles";
        style.textContent = `
            /* Botón flotante sobre cada nodo BPM al hacer hover */
            .bpm-node .bpm-hover-resubmit {
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.16s ease;
                cursor: pointer;
            }
            .bpm-node:hover .bpm-hover-resubmit,
            .bpm-node:focus-within .bpm-hover-resubmit {
                opacity: 1;
                pointer-events: all;
            }
            .bpm-hover-resubmit .resubmit-pill-bg {
                fill: #4F6BED;
                stroke: #FFFFFF;
                stroke-width: 1.5;
                filter: drop-shadow(0 3px 6px rgba(79, 107, 237, 0.35));
                transition: fill 0.15s ease;
            }
            .bpm-hover-resubmit:hover .resubmit-pill-bg {
                fill: #6D28D9;
            }
            .bpm-hover-resubmit .resubmit-pill-text {
                fill: #FFFFFF;
                font-size: 11px;
                font-weight: 700;
                pointer-events: none;
            }

            /* Botón rápido en alerta de proceso roto */
            .btn-resubmit-inline {
                margin-left: 10px;
                padding: 4px 12px;
                border: none;
                border-radius: 8px;
                background: linear-gradient(135deg, #4F6BED 0%, #7C3AED 100%);
                color: #fff;
                font-weight: 600;
                font-size: 12px;
                cursor: pointer;
            }
            .btn-resubmit-inline:hover {
                filter: brightness(1.08);
            }

            /* Modal de Resubmit */
            #resubmitDialog {
                width: min(920px, 94vw);
                max-height: 90vh;
                border: 1px solid var(--line, #e4e9f2);
                border-radius: 16px;
                padding: 0;
                background: var(--card, #ffffff);
                color: var(--ink, #1d2939);
                box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35);
            }
            #resubmitDialog::backdrop {
                background: rgba(15, 23, 42, 0.58);
                backdrop-filter: blur(3px);
            }
            .resubmit-modal-inner {
                display: flex;
                flex-direction: column;
                max-height: 88vh;
                padding: 20px 24px;
                gap: 14px;
            }
            .resubmit-meta-grid {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
                gap: 10px;
                background: rgba(79, 107, 237, 0.06);
                padding: 12px;
                border-radius: 10px;
                border: 1px solid rgba(79, 107, 237, 0.2);
            }
            .resubmit-field label {
                display: block;
                font-size: 11px;
                font-weight: 700;
                text-transform: uppercase;
                opacity: 0.75;
                margin-bottom: 4px;
            }
            .resubmit-field input {
                width: 100%;
                padding: 7px 10px;
                border-radius: 8px;
                border: 1px solid var(--line, #cbd5e1);
                background: var(--bg, #f8fafc);
                color: inherit;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 12.5px;
            }
            .resubmit-editor-bar {
                display: flex;
                justify-content: space-between;
                align-items: center;
                flex-wrap: wrap;
                gap: 8px;
            }
            #resubmitTaskDataEditor {
                width: 100%;
                min-height: 360px;
                max-height: 48vh;
                resize: vertical;
                padding: 14px;
                border-radius: 10px;
                border: 1px solid #334155;
                background: #0F172A;
                color: #E2E8F0;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 12.5px;
                line-height: 1.5;
                tab-size: 2;
            }
            .resubmit-status-box {
                font-size: 13px;
                padding: 10px 12px;
                border-radius: 8px;
                display: none;
            }
            .resubmit-status-box.is-error {
                display: block;
                background: rgba(239, 91, 91, 0.14);
                color: #EF5B5B;
                border: 1px solid rgba(239, 91, 91, 0.35);
            }
            .resubmit-status-box.is-ok {
                display: block;
                background: rgba(34, 176, 125, 0.14);
                color: #22B07D;
                border: 1px solid rgba(34, 176, 125, 0.35);
            }
            .resubmit-footer {
                display: flex;
                justify-content: flex-end;
                gap: 10px;
                padding-top: 8px;
                border-top: 1px solid var(--line, #e4e9f2);
            }
        `;
        document.head.appendChild(style);
    }

    if (!document.getElementById("resubmitDialog")) {
        const dialog = document.createElement("dialog");
        dialog.id = "resubmitDialog";
        dialog.innerHTML = `
            <div class="resubmit-modal-inner">
                <div class="panel-header" style="margin:0;">
                    <div>
                        <h3 style="margin:0;">↻ Reenviar Paso (Resubmit Step)</h3>
                        <small id="resubmitSourceHint" class="muted-text"></small>
                    </div>
                    <button type="button" class="btn" id="btnCloseResubmitModal">Cerrar</button>
                </div>

                <div class="resubmit-meta-grid">
                    <div class="resubmit-field">
                        <label for="resubmitInputInstanceId">processInstanceId (Instancia Hija)</label>
                        <input type="text" id="resubmitInputInstanceId">
                    </div>
                    <div class="resubmit-field">
                        <label for="resubmitInputStepId">stepId</label>
                        <input type="text" id="resubmitInputStepId">
                    </div>
                    <div class="resubmit-field">
                        <label for="resubmitInputStepName">stepName</label>
                        <input type="text" id="resubmitInputStepName">
                    </div>
                </div>

                <div class="resubmit-editor-bar">
                    <strong style="font-size:13px;">Canónico TaskData (puedes modificar cualquier campo antes de enviar)</strong>
                    <div style="display:flex; gap:6px;">
                        <button type="button" class="btn" id="btnFormatResubmitJson" style="padding:4px 10px; font-size:12px;">Formatear JSON</button>
                        <button type="button" class="btn" id="btnResetResubmitJson" style="padding:4px 10px; font-size:12px;">Restaurar original</button>
                    </div>
                </div>

                <textarea id="resubmitTaskDataEditor" spellcheck="false"></textarea>
                <div id="resubmitStatusBox" class="resubmit-status-box"></div>

                <div class="resubmit-footer">
                    <button type="button" class="btn" id="btnCancelResubmit">Cancelar</button>
                    <button type="button" class="btn-webhook-cta" id="btnConfirmResubmit">
                        <span>↻ Ejecutar Resubmit</span>
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);

        // Eventos del modal
        const closeModal = () => dialog.close();
        $("#btnCloseResubmitModal").addEventListener("click", closeModal);
        $("#btnCancelResubmit").addEventListener("click", closeModal);
        dialog.addEventListener("click", (e) => {
            if (e.target === dialog) closeModal();
        });

        $("#btnFormatResubmitJson").addEventListener("click", () => {
            const editor = $("#resubmitTaskDataEditor");
            const statusBox = $("#resubmitStatusBox");
            try {
                const parsed = JSON.parse(editor.value);
                editor.value = JSON.stringify(parsed, null, 2);
                statusBox.className = "resubmit-status-box";
                statusBox.textContent = "";
            } catch (err) {
                statusBox.className = "resubmit-status-box is-error";
                statusBox.textContent = "JSON inválido: " + err.message;
            }
        });

        $("#btnResetResubmitJson").addEventListener("click", () => {
            $("#resubmitTaskDataEditor").value = bpm.resubmitOriginalJson;
            const statusBox = $("#resubmitStatusBox");
            statusBox.className = "resubmit-status-box";
            statusBox.textContent = "";
        });

        $("#btnConfirmResubmit").addEventListener("click", executeBpmResubmit);
    }
}

/** Parsea recursivamente strings que contengan JSON válido para no perder sub-estructuras */
function deepExpandJson(val) {
    if (typeof val === "string") {
        const trimmed = val.trim();
        if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
            try {
                return deepExpandJson(JSON.parse(trimmed));
            } catch {
                return val;
            }
        }
        return val;
    }
    if (Array.isArray(val)) {
        return val.map(deepExpandJson);
    }
    if (val && typeof val === "object") {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            out[k] = deepExpandJson(v);
        }
        return out;
    }
    return val;
}

/** Mezcla profunda de objetos sin sobrescribir objetos anidados completos */
function deepMergeObjects(target, source) {
    const output = { ...(target || {}) };
    if (!source || typeof source !== "object") return output;

    for (const [key, value] of Object.entries(source)) {
        if (
            value && typeof value === "object" && !Array.isArray(value) &&
            output[key] && typeof output[key] === "object" && !Array.isArray(output[key])
        ) {
            output[key] = deepMergeObjects(output[key], value);
        } else if (value !== undefined) {
            output[key] = value;
        }
    }
    return output;
}

/** Deduce el nombre del canónico `dt_*` a partir del proceso hijo o llamadas de negocio */
function inferCanonicalDtName(childProcess, instanceMessages) {
    // 1. Buscar llave dt_* explícita en mensajes webhook (distinta a dt_ContextoTransaccional y dt_authenticate)
    for (const msg of instanceMessages) {
        try {
            const rawObj = JSON.parse(msg.rawJson || "{}");
            const dtKey = Object.keys(rawObj).find((k) =>
                /^dt_/i.test(k) &&
                k !== "dt_ContextoTransaccional" &&
                k !== "dt_authenticate"
            );
            if (dtKey) return dtKey;
            if (rawObj?.dt_ContextoTransaccional?.txId && /^dt_/i.test(rawObj.dt_ContextoTransaccional.txId)) {
                return rawObj.dt_ContextoTransaccional.txId;
            }
        } catch { /* ignorar */ }
    }

    // 2. Buscar buildingBlock en registros de /business de esa instancia hija
    const call = [...state.records.values()].find((r) =>
        r.processInstanceId === childProcess.instanceId &&
        r.buildingBlock &&
        r.buildingBlock !== "(sin bloque)"
    );
    if (call) {
        return call.buildingBlock.startsWith("dt_") ? call.buildingBlock : `dt_${call.buildingBlock}`;
    }

    // 3. Derivar del nombre del proceso hijo (ej. "SP_Perfilamiento" -> "dt_perfilamiento")
    const cleanName = String(childProcess.name || "proceso")
        .replace(/^(SP[._]|FP[._])/i, "")
        .trim();
    const camel = cleanName ? cleanName.charAt(0).toLowerCase() + cleanName.slice(1) : "proceso";
    return camel.startsWith("dt_") ? camel : `dt_${camel}`;
}

/**
 * Extrae o envuelve la respuesta de getTaskData / webhook garantizando SIEMPRE:
 * {
 *   "TaskData": {
 *     "dt_<canonico>": { ... }
 *   }
 * }
 */
function normalizeToCanonicalTaskData(rawSource, canonicalDtKey, contextOverrides) {
    const expanded = deepExpandJson(rawSource);
    let innerTaskData = null;

    // Desempaquetar contenedores habituales de getTaskData (results, Items, taskData, TaskData, data, document)
    const candidates = [
        expanded?.TaskData,
        expanded?.taskData,
        expanded?.results?.[0]?.TaskData,
        expanded?.results?.[0]?.taskData,
        expanded?.results?.[0]?.data,
        expanded?.results?.[0]?.payload,
        expanded?.results?.[0],
        expanded?.Items?.[0]?.TaskData,
        expanded?.Items?.[0]?.taskData,
        expanded?.Items?.[0],
        expanded?.response?.TaskData,
        expanded?.response?.taskData,
        expanded?.response,
        expanded,
    ];

    for (const candidate of candidates) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
        const keys = Object.keys(candidate);
        // Si ya tiene directamente una raíz dt_* (ej. dt_perfilamiento)
        const mainDtKey = keys.find((k) =>
            /^dt_/i.test(k) && k !== "dt_ContextoTransaccional" && k !== "dt_authenticate"
        );
        if (mainDtKey) {
            innerTaskData = { [mainDtKey]: candidate[mainDtKey] };
            // Si había hermanos fuera del dt_ principal, conservarlos sin perder nada
            for (const k of keys) {
                if (k !== mainDtKey) innerTaskData[k] = candidate[k];
            }
            canonicalDtKey = mainDtKey;
            break;
        }
    }

    // Si el objeto traía los campos sueltos (ej. dt_ContextoTransaccional, compuertas, simulation...) sin la llave padre dt_*
    if (!innerTaskData) {
        const baseObj = (expanded && typeof expanded === "object" && !Array.isArray(expanded)) ? expanded : {};
        // Evitar meter metadatos planos de la tabla de tareas si venía de results[0]
        const payloadObj = (baseObj.results?.[0] && typeof baseObj.results[0] === "object")
            ? baseObj.results[0]
            : baseObj;

        innerTaskData = {
            [canonicalDtKey]: { ...payloadObj }
        };
    }

    // Asegurar que dentro de dt_* exista dt_ContextoTransaccional sincronizado con la instancia HIJA y el paso actual
    const dtContent = innerTaskData[canonicalDtKey] || {};
    const existingCtx = dtContent.dt_ContextoTransaccional || {};

    dtContent.dt_ContextoTransaccional = {
        processDefinitionName: existingCtx.processDefinitionName || contextOverrides.processName || "",
        applicationUserId: existingCtx.applicationUserId ?? "",
        txStartDate: existingCtx.txStartDate || contextOverrides.txStartDate || "",
        stopInstance: existingCtx.stopInstance ?? "",
        product: existingCtx.product || contextOverrides.product || "",
        taskId: existingCtx.taskId ?? contextOverrides.taskId ?? "",
        sessionDialogueIdentification: existingCtx.sessionDialogueIdentification || contextOverrides.sessionId || "",
        customProcessInstanceId: existingCtx.customProcessInstanceId || contextOverrides.customProcessInstanceId || "",
        processInstanceID: contextOverrides.processInstanceId, // SIEMPRE el ID de la instancia hija
        txId: existingCtx.txId || canonicalDtKey,
        stepId: contextOverrides.stepId,
        channelScreen: existingCtx.channelScreen ?? "",
        stepName: contextOverrides.stepName,
        customTaskId: existingCtx.customTaskId ?? "",
        executorUserId: existingCtx.executorUserId ?? "",
        completeTask: existingCtx.completeTask ?? "",
        exitCode: existingCtx.exitCode ?? "",
        channel: existingCtx.channel ?? "9",
        ...existingCtx,
        // Forzamos que processInstanceID, stepId y stepName reflejen el paso hijo a reenviar
        processInstanceID: contextOverrides.processInstanceId,
        stepId: contextOverrides.stepId,
        stepName: contextOverrides.stepName,
    };

    if (dtContent.simulation === undefined) {
        dtContent.simulation = false;
    }

    innerTaskData[canonicalDtKey] = dtContent;

    return {
        TaskData: innerTaskData
    };
}

/**
 * Reconstruye el canónico completo del paso consultando getTaskData (si hay taskId)
 * y fusionando los mensajes de webHookMessage de esa instancia hija para no perder ningún campo.
 */
async function reconstructCanonicalTaskData(target) {
    const { childProcess, targetNode, processInstanceId, stepId, stepName } = target;

    // 1. Mensajes webhook pertenecientes a esta instancia hija
    const instanceMsgs = bpm.messages.filter((m) => m.processInstanceId === processInstanceId);
    const parentId = instanceMsgs.find((m) => m.customProcessInstanceId)?.customProcessInstanceId
        || bpm.processes.find((p) => p.role === "parent")?.instanceId
        || "";

    const canonicalDtKey = inferCanonicalDtName(childProcess, instanceMsgs);

    // 2. Fusionar todos los mensajes webhook de la instancia hija como base (por si getTaskData no está disponible)
    let mergedWebhookContent = {};
    let latestTaskId = "";
    let product = "";
    let txStartDate = "";

    for (const msg of instanceMsgs) {
        if (msg.taskId) latestTaskId = msg.taskId;
        if (msg.product) product = msg.product;
        if (msg.startTime) txStartDate = msg.startTime;

        try {
            const parsedRaw = deepExpandJson(JSON.parse(msg.rawJson || "{}"));
            if (parsedRaw[canonicalDtKey] && typeof parsedRaw[canonicalDtKey] === "object") {
                mergedWebhookContent = deepMergeObjects(mergedWebhookContent, parsedRaw[canonicalDtKey]);
            } else {
                mergedWebhookContent = deepMergeObjects(mergedWebhookContent, parsedRaw);
            }
        } catch { /* ignorar */ }
    }

    // Priorizar el taskId exacto del paso si existe
    const stepExactMsg = [...instanceMsgs].reverse().find((m) => bpmMessageField(m, "stepId") === stepId && m.taskId);
    const taskIdToFetch = stepExactMsg?.taskId || latestTaskId;

    const contextOverrides = {
        processInstanceId,
        customProcessInstanceId: parentId,
        sessionId: bpm.sessionId,
        processName: childProcess.name,
        stepId,
        stepName,
        taskId: taskIdToFetch,
        product,
        txStartDate,
    };

    // 3. Si tenemos un taskId en la instancia hija, consultar getTaskData para traer el canónico íntegro
    let sourceLabel = "Reconstruido desde contexto de webHookMessage";
    let rawTaskDataResponse = null;

    if (taskIdToFetch) {
        try {
            rawTaskDataResponse = await getTaskData(taskIdToFetch);
            sourceLabel = `Canónico recuperado desde getTaskData (taskId: ${taskIdToFetch})`;
        } catch (err) {
            console.warn("[RESUBMIT] getTaskData falló, usando reconstrucción por webhook:", err);
            sourceLabel = `getTaskData no disponible (${err.message}); reconstruido desde webHookMessage`;
        }
    }

    // Combinar base de webhook con la respuesta completa de getTaskData para no perder ningún campo
    let combinedSource = mergedWebhookContent;
    if (rawTaskDataResponse) {
        const normalizedFromTask = normalizeToCanonicalTaskData(rawTaskDataResponse, canonicalDtKey, contextOverrides);
        const normalizedFromWh = Object.keys(mergedWebhookContent).length
            ? normalizeToCanonicalTaskData(mergedWebhookContent, canonicalDtKey, contextOverrides)
            : { TaskData: {} };

        return {
            canonical: deepMergeObjects(normalizedFromWh, normalizedFromTask),
            sourceLabel,
        };
    }

    return {
        canonical: normalizeToCanonicalTaskData(combinedSource, canonicalDtKey, contextOverrides),
        sourceLabel,
    };
}

/** Abre el modal de Resubmit precargando stepId, stepName, processInstanceId (hijo) y el canónico TaskData */
async function openResubmitModal(laneIndex, stepIndex) {
    ensureResubmitDialogAndStyles();

    const target = bpmResolveChildTarget(laneIndex, stepIndex);
    if (!target) {
        alert("El reenvío (Resubmit) debe ejecutarse sobre un paso de una instancia hija (Building Block), no sobre la instancia padre.");
        return;
    }

    const dialog = $("#resubmitDialog");
    const statusBox = $("#resubmitStatusBox");
    const editor = $("#resubmitTaskDataEditor");
    const hint = $("#resubmitSourceHint");
    const confirmBtn = $("#btnConfirmResubmit");

    statusBox.className = "resubmit-status-box";
    statusBox.textContent = "";
    confirmBtn.disabled = true;

    $("#resubmitInputInstanceId").value = target.processInstanceId;
    $("#resubmitInputStepId").value = target.stepId;
    $("#resubmitInputStepName").value = target.stepName;
    hint.textContent = "Reconstruyendo canónico TaskData del paso…";
    editor.value = "{\n  \"cargando\": \"Reconstruyendo canónico TaskData...\"\n}";

    if (!dialog.open) dialog.showModal();

    try {
        const { canonical, sourceLabel } = await reconstructCanonicalTaskData(target);
        const formatted = JSON.stringify(canonical, null, 2);
        bpm.resubmitOriginalJson = formatted;
        editor.value = formatted;
        hint.textContent = `${sourceLabel} · Ambiente: ${state.env}`;
    } catch (error) {
        const fallback = JSON.stringify({
            TaskData: {
                [inferCanonicalDtName(target.childProcess, [])]: {
                    dt_ContextoTransaccional: {
                        processDefinitionName: target.childProcess.name || "",
                        sessionDialogueIdentification: bpm.sessionId || "",
                        processInstanceID: target.processInstanceId,
                        stepId: target.stepId,
                        stepName: target.stepName,
                    },
                    simulation: false,
                }
            }
        }, null, 2);
        bpm.resubmitOriginalJson = fallback;
        editor.value = fallback;
        hint.textContent = `Plantilla base generada (${error.message}) · Ambiente: ${state.env}`;
    } finally {
        confirmBtn.disabled = false;
    }
}

/** Envía el POST autenticado al endpoint /rad/BC_SRV_Transversales.api.provider:bpm/v1/resubmitTask */
async function executeBpmResubmit() {
    const processInstanceId = $("#resubmitInputInstanceId").value.trim();
    const stepId = $("#resubmitInputStepId").value.trim();
    const stepName = $("#resubmitInputStepName").value.trim();
    const rawEditorText = $("#resubmitTaskDataEditor").value.trim();
    const statusBox = $("#resubmitStatusBox");
    const confirmBtn = $("#btnConfirmResubmit");

    statusBox.className = "resubmit-status-box";
    statusBox.textContent = "";

    if (!processInstanceId || !stepId) {
        statusBox.className = "resubmit-status-box is-error";
        statusBox.textContent = "processInstanceId (hijo) y stepId son obligatorios.";
        return;
    }

    // Guardia adicional: verificar que NO se esté enviando el ID de la instancia padre
    const parentProc = bpm.processes.find((p) => p.role === "parent");
    if (parentProc && parentProc.instanceId === processInstanceId && bpm.processes.length > 1) {
        statusBox.className = "resubmit-status-box is-error";
        statusBox.textContent = "Error de seguridad: El processInstanceId ingresado corresponde a la instancia PADRE. Debes usar el processInstanceId de la instancia HIJA.";
        return;
    }

    let parsedTaskData;
    try {
        parsedTaskData = JSON.parse(rawEditorText);
    } catch (err) {
        statusBox.className = "resubmit-status-box is-error";
        statusBox.textContent = "El JSON de TaskData tiene un error de sintaxis: " + err.message;
        return;
    }

    // Garantizar que el wrapper obligatorio "TaskData" esté presente
    const taskDataPayload = parsedTaskData.TaskData
        ? parsedTaskData
        : { TaskData: parsedTaskData };

    const coreFields = {
        stepName,
        stepId,
        processInstanceId,
        taskData: taskDataPayload,
    };

    const requestBody = BPM_RESUBMIT_CONFIG.wrapRootWithOperationName
        ? { [BPM_RESUBMIT_CONFIG.rootWrapperKey]: coreFields }
        : coreFields;

    const url = currentEnvironment().host + BPM_RESUBMIT_CONFIG.basePath;

    confirmBtn.disabled = true;
    const prevHtml = confirmBtn.innerHTML;
    confirmBtn.innerHTML = "<span>Enviando a webMethods…</span>";
    Loader.start();

    try {
        if (state.demoMode) {
            await new Promise((r) => setTimeout(r, 600));
            statusBox.className = "resubmit-status-box is-ok";
            statusBox.textContent = `[DEMO] Paso ${stepId} reenviado correctamente para la instancia hija ${processInstanceId}.`;
            return;
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);

        try {
            const response = await fetch(url, {
                method: BPM_RESUBMIT_CONFIG.method,
                signal: controller.signal,
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Authorization": buildAuthHeader(),
                },
                body: JSON.stringify(requestBody),
            });

            const respText = await response.text();
            let respJson = null;
            try { respJson = JSON.parse(respText); } catch { /* texto plano */ }

            if (!response.ok) {
                const detail = respJson ? JSON.stringify(respJson) : respText || `HTTP ${response.status}`;
                throw new Error(`HTTP ${response.status}: ${detail}`);
            }

            statusBox.className = "resubmit-status-box is-ok";
            statusBox.textContent = `Resubmit enviado con éxito (${stepId} · instancia hija ${shortId(processInstanceId)}). Recargando diagrama…`;

            // Recargar el diagrama después de 1.2s para reflejar el nuevo avance del proceso
            setTimeout(() => {
                reloadBpmDiagram();
            }, 1200);
        } finally {
            clearTimeout(timeout);
        }
    } catch (error) {
        const msg = error.name === "AbortError" ? "Tiempo de espera agotado" : error.message;
        statusBox.className = "resubmit-status-box is-error";
        statusBox.textContent = `No se pudo ejecutar resubmitTask: ${msg}`;
    } finally {
        Loader.stop();
        confirmBtn.disabled = false;
        confirmBtn.innerHTML = prevHtml;
    }
}


/* ==========================================================
   8. EVENTOS Y ZOOM
   ========================================================== */

function applyZoom() {
    const svg = $("#bpmDiagram svg");
    if (svg) {
        svg.style.transform = `scale(${bpm.scale})`;
        svg.style.transformOrigin = "top left";
    }
    updateZoomUI();
    updateStickyHeaders();
}

function updateZoomUI() {
    $("#bpmZoomLevel").textContent = Math.round(bpm.scale * 100) + "%";
}

function setZoom(newScale) {
    bpm.scale = Math.min(Math.max(0.2, newScale), 3);
    applyZoom();
}

function bindBpmZoom(area) {
    area.addEventListener("wheel", (event) => {
        if (!event.ctrlKey) return;
        event.preventDefault();

        const zoomSpeed = 0.1;
        const delta = event.deltaY < 0 ? zoomSpeed : -zoomSpeed;
        setZoom(bpm.scale + delta);
    }, { passive: false });
}

function bindBpmPan(area) {
    const DRAG_THRESHOLD = 5;
    let start = null;
    let dragging = false;
    let suppressClick = false;

    area.addEventListener("pointerdown", (event) => {
        if (event.pointerType !== "mouse" || event.button !== 0) return;
        // Si hizo clic directamente en el botón flotante "↻ Reenviar", no iniciar pan
        if (event.target.closest("[data-resubmit-node]")) return;

        const box = area.getBoundingClientRect();
        const onScrollbar = event.clientX > box.right - 16 || event.clientY > box.bottom - 16;
        if (onScrollbar) return;
        start = { id: event.pointerId, x: event.clientX, y: event.clientY, left: area.scrollLeft, top: area.scrollTop };
    });

    area.addEventListener("pointermove", (event) => {
        if (!start || event.pointerId !== start.id) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;

        if (!dragging) {
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            dragging = true;
            area.classList.add("is-panning");
            area.setPointerCapture(event.pointerId);
        }
        area.scrollLeft = start.left - dx;
        area.scrollTop = start.top - dy;
    });

    const stopDragging = () => {
        if (!start) return;
        if (dragging) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
            area.classList.remove("is-panning");
            if (area.hasPointerCapture(start.id)) area.releasePointerCapture(start.id);
        }
        start = null;
        dragging = false;
    };
    area.addEventListener("pointerup", stopDragging);
    area.addEventListener("pointercancel", stopDragging);

    area.addEventListener("click", (event) => {
        if (suppressClick) {
            event.stopImmediatePropagation();
            event.preventDefault();
        }
    }, true);
}

function toggleFullscreenBpm() {
    const bpmCard = $("#bpmCardContainer");
    if (!document.fullscreenElement) {
        if (bpmCard.requestFullscreen) {
            bpmCard.requestFullscreen();
        } else if (bpmCard.webkitRequestFullscreen) {
            bpmCard.webkitRequestFullscreen();
        } else if (bpmCard.msRequestFullscreen) {
            bpmCard.msRequestFullscreen();
        }
        $("#btnBpmFullscreen").textContent = "🗗 Salir";
        $("#bpmDiagram").style.maxHeight = "calc(100vh - 100px)";
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        } else if (document.msExitFullscreen) {
            document.msExitFullscreen();
        }
        $("#btnBpmFullscreen").textContent = "⛶ Pantalla Completa";
        $("#bpmDiagram").style.maxHeight = "65vh";
    }
}

function reloadBpmDiagram() {
    if (!bpm.query) return;

    if (bpm.sessionId) {
        state.responsesBySession.delete(bpm.sessionId);
    }
    searchBpm(bpm.query);
}

function smoothScrollDiagram(targetX) {
    const diagram = $("#bpmDiagram");
    const startX = diagram.scrollLeft;
    const distance = targetX - startX;

    if (Math.abs(distance) < 2) return;

    const duration = 400;
    const startTime = performance.now();

    function step(currentTime) {
        const elapsed = currentTime - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const ease = progress < 0.5 ? 2 * progress * progress : 1 - Math.pow(-2 * progress + 2, 2) / 2;

        diagram.scrollLeft = startX + distance * ease;
        updateStickyHeaders();

        if (progress < 1) {
            requestAnimationFrame(step);
        }
    }
    requestAnimationFrame(step);
}

function bindBpmEvents() {
    ensureResubmitDialogAndStyles();

    $("#btnBpmSearch").addEventListener("click", () => searchBpm());
    $("#inputBpmQuery").addEventListener("keydown", (event) => {
        if (event.key === "Enter") searchBpm();
    });

    const diagram = $("#bpmDiagram");
    bindBpmPan(diagram);
    bindBpmZoom(diagram);

    let isTicking = false;
    diagram.addEventListener("scroll", () => {
        if (!isTicking) {
            window.requestAnimationFrame(() => {
                updateStickyHeaders();
                isTicking = false;
            });
            isTicking = true;
        }
    });

    $("#btnBpmZoomIn").addEventListener("click", () => setZoom(bpm.scale + 0.2));
    $("#btnBpmZoomOut").addEventListener("click", () => setZoom(bpm.scale - 0.2));
    $("#btnBpmResetZoom").addEventListener("click", () => setZoom(1));
    $("#btnBpmFullscreen").addEventListener("click", toggleFullscreenBpm);
    $("#btnBpmReload").addEventListener("click", reloadBpmDiagram);

    document.addEventListener("fullscreenchange", () => {
        if (!document.fullscreenElement) {
            $("#btnBpmFullscreen").textContent = "⛶ Pantalla Completa";
            $("#bpmDiagram").style.maxHeight = "65vh";
        }
    });

    const openFrom = (target) => {
        const node = target.closest(".bpm-node");
        if (node) openBpmStep(Number(node.dataset.lane), Number(node.dataset.step));
        return Boolean(node);
    };

    diagram.addEventListener("click", (event) => {
        // 1. Interceptar clic en el botón flotante de hover "↻ Reenviar" del nodo
        const resubmitTrigger = event.target.closest("[data-resubmit-node]");
        if (resubmitTrigger) {
            event.stopPropagation();
            const [lane, step] = resubmitTrigger.dataset.resubmitNode.split(":").map(Number);
            openResubmitModal(lane, step);
            return;
        }

        // 2. Validar si el clic fue en la banda izquierda del carril
        const laneHeader = event.target.closest("[data-scroll-to-lane]");
        if (laneHeader) {
            const laneIndex = Number(laneHeader.dataset.scrollToLane);
            const process = bpm.processes[laneIndex];

            if (process && process.nodes.length > 0) {
                const lastNode = process.nodes[process.nodes.length - 1];
                const scrollTargetX = (lastNode.x * bpm.scale) - BPM_LAYOUT.laneLabelWidth - 50;
                smoothScrollDiagram(Math.max(0, scrollTargetX));
            }
            return;
        }

        // 3. Comportamiento normal: abrir detalle si se tocó un nodo
        openFrom(event.target);
    });

    // --- LÓGICA DEL TOOLTIP PERSONALIZADO ---
    const tooltip = document.createElement("div");
    tooltip.className = "bpm-custom-tooltip";
    document.body.appendChild(tooltip);

    diagram.addEventListener("mouseover", (event) => {
        if (event.target.closest("[data-resubmit-node]")) {
            tooltip.innerHTML = "<b>↻ Reenviar paso</b><br><span>Editar canónico TaskData y hacer resubmit en instancia hija</span>";
            tooltip.classList.add("show");
            return;
        }

        const node = event.target.closest(".bpm-node");
        const simpleTooltip = event.target.closest("[data-custom-tooltip]");

        if (node) {
            const { bpmType, bpmTitle, bpmId, bpmStatus } = node.dataset;
            tooltip.innerHTML = `<b>${bpmType}</b><br>${bpmTitle}<br><span>${bpmId} · ${bpmStatus}</span>`;
            tooltip.classList.add("show");
        } else if (simpleTooltip) {
            tooltip.innerHTML = simpleTooltip.dataset.customTooltip;
            tooltip.classList.add("show");
        }
    });

    diagram.addEventListener("mousemove", (event) => {
        if (tooltip.classList.contains("show")) {
            let x = event.clientX + 15;
            let y = event.clientY + 15;

            const rect = tooltip.getBoundingClientRect();
            if (x + rect.width > window.innerWidth) x = event.clientX - rect.width - 15;
            if (y + rect.height > window.innerHeight) y = event.clientY - rect.height - 15;

            tooltip.style.left = x + "px";
            tooltip.style.top = y + "px";
        }
    });

    diagram.addEventListener("mouseout", (event) => {
        const node = event.target.closest(".bpm-node");
        const simpleTooltip = event.target.closest("[data-custom-tooltip]");
        if (node || simpleTooltip) tooltip.classList.remove("show");
    });

    diagram.addEventListener("keydown", (event) => {
        if ((event.key === "Enter" || event.key === " ") && openFrom(event.target)) event.preventDefault();
    });

    // Enlace "Ver detalle", botón "Reenviar paso" de la alerta de proceso roto y "Recargar diagrama"
    $("#bpmSummary").addEventListener("click", (event) => {
        if (event.target.closest("#btnReloadBpm")) {
            reloadBpmDiagram();
            return;
        }

        const resubmitBtn = event.target.closest("[data-resubmit-node]");
        if (resubmitBtn) {
            const [lane, step] = resubmitBtn.dataset.resubmitNode.split(":").map(Number);
            openResubmitModal(lane, step);
            return;
        }

        const link = event.target.closest("[data-bpm-open]");
        if (!link) return;
        const [lane, step] = link.dataset.bpmOpen.split(":").map(Number);
        openBpmStep(lane, step);
    });

    // Botón "Ver diagrama BPM" y botón "Reenviar paso (Resubmit)" dentro del #drawer
    $("#drawer").addEventListener("click", (event) => {
        const resubmitDrawerBtn = event.target.closest("[data-drawer-resubmit]");
        if (resubmitDrawerBtn) {
            const [lane, step] = resubmitDrawerBtn.dataset.drawerResubmit.split(":").map(Number);
            openResubmitModal(lane, step);
            return;
        }

        const button = event.target.closest("[data-bpm-query]");
        if (!button) return;
        closeDetail();
        showTab("webmethods");
        searchBpm(button.dataset.bpmQuery);
    });
}

bindBpmEvents();
