"use strict";

/* ==========================================================
   MÓDULO RUN API (Cliente HTTP estilo Postman para webMethods)
   Endpoint destino: /rad/endpoints:api/runtimeAPI
   Depende de app.js (state, currentEnvironment, buildAuthHeader,
   getWebhookMessages, normalizeWebhookMessage, getTaskData,
   Loader, escapeHtml, copyToClipboard)
   ========================================================== */

const RUN_API_CONFIG = {
    endpoint: "/rad/endpoints:api/runtimeAPI",
    useAuth: true, // Envía Authorization Basic del ambiente activo (DEV / QA / PROD)
};

const RunApiModal = (() => {
    let currentCtx = null; // { record, response, requestBody, dtName, dtCanonical, dtAuthenticate, dtContexto }
    let activeReqTab = "body";

    /* ----------------------------------------------------------
       1. ESTILOS Y DOM DEL MODAL (se inyectan una sola vez)
       ---------------------------------------------------------- */
    function ensureModal() {
        if (!document.getElementById("runApiStyles")) {
            const style = document.createElement("style");
            style.id = "runApiStyles";
            style.textContent = `
                /* Botón en el Drawer */
                .btn-run-api-cta {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    gap: 8px;
                    padding: 10px 18px;
                    border: none;
                    border-radius: 10px;
                    background: linear-gradient(135deg, #F97316 0%, #EA580C 100%);
                    color: #ffffff;
                    font-family: inherit;
                    font-size: 0.9rem;
                    font-weight: 600;
                    line-height: 1;
                    cursor: pointer;
                    box-shadow: 0 4px 12px rgba(249, 115, 22, 0.28);
                    transition: transform 0.15s ease, box-shadow 0.15s ease, filter 0.15s ease;
                }
                .btn-run-api-cta svg { flex-shrink: 0; stroke: currentColor; }
                .btn-run-api-cta:hover {
                    transform: translateY(-1px);
                    box-shadow: 0 6px 16px rgba(249, 115, 22, 0.38);
                    filter: brightness(1.06);
                }
                .btn-run-api-cta:active { transform: translateY(0); }

                /* Modal estilo Postman centrado */
                #runApiDialog {
                    position: fixed;
                    inset: 0;
                    margin: auto;
                    width: min(1140px, 95vw);
                    height: min(88vh, 860px);
                    max-height: 92vh;
                    border: 1px solid var(--line, #2d3748);
                    border-radius: 16px;
                    padding: 0;
                    background: var(--card, #111827);
                    color: var(--ink, #f1f5f9);
                    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.45);
                    z-index: 10000;
                    overflow: hidden;
                }
                #runApiDialog::backdrop {
                    background: rgba(15, 23, 42, 0.65);
                    backdrop-filter: blur(4px);
                }
                .ra-shell {
                    display: flex;
                    flex-direction: column;
                    height: 100%;
                }
                .ra-header {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    padding: 12px 18px;
                    border-bottom: 1px solid var(--line, #2d3748);
                    gap: 12px;
                }
                .ra-title-group {
                    display: flex;
                    align-items: center;
                    gap: 10px;
                }
                .ra-badge-postman {
                    background: rgba(249, 115, 22, 0.16);
                    color: #FB923C;
                    border: 1px solid rgba(249, 115, 22, 0.35);
                    font-size: 11px;
                    font-weight: 700;
                    padding: 3px 8px;
                    border-radius: 999px;
                    letter-spacing: 0.4px;
                }
                .ra-url-bar {
                    display: flex;
                    gap: 8px;
                    padding: 12px 18px;
                    background: rgba(79, 107, 237, 0.04);
                    border-bottom: 1px solid var(--line, #2d3748);
                }
                .ra-method-select {
                    width: 112px;
                    padding: 9px 10px;
                    border-radius: 8px;
                    border: 1px solid var(--line, #334155);
                    background: var(--bg, #0f172a);
                    color: inherit;
                    font-weight: 700;
                    font-size: 13px;
                    cursor: pointer;
                }
                .ra-url-input {
                    flex: 1;
                    padding: 9px 12px;
                    border-radius: 8px;
                    border: 1px solid var(--line, #334155);
                    background: var(--bg, #0f172a);
                    color: inherit;
                    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                    font-size: 13px;
                }
                .ra-send-btn {
                    padding: 0 22px;
                    border: none;
                    border-radius: 8px;
                    background: linear-gradient(135deg, #F97316 0%, #EA580C 100%);
                    color: #fff;
                    font-weight: 700;
                    font-size: 13.5px;
                    cursor: pointer;
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                }
                .ra-send-btn:disabled { opacity: 0.6; cursor: wait; }
                .ra-send-btn:hover:not(:disabled) { filter: brightness(1.08); }

                /* Cuerpo dividido (Request arriba / Response abajo) */
                .ra-workspace {
                    flex: 1;
                    display: grid;
                    grid-template-rows: 1.15fr 0.85fr;
                    min-height: 0;
                    overflow: hidden;
                }
                .ra-pane {
                    display: flex;
                    flex-direction: column;
                    min-height: 0;
                    overflow: hidden;
                }
                .ra-pane + .ra-pane {
                    border-top: 2px solid var(--line, #2d3748);
                }

                /* Tabs estilo Postman */
                .ra-tabs {
                    display: flex;
                    align-items: center;
                    gap: 4px;
                    padding: 0 18px;
                    border-bottom: 1px solid var(--line, #2d3748);
                    background: rgba(148, 163, 184, 0.04);
                    overflow-x: auto;
                }
                .ra-tab-btn {
                    padding: 9px 14px;
                    border: none;
                    border-bottom: 2px solid transparent;
                    background: transparent;
                    color: var(--muted, #94a3b8);
                    font-size: 12.5px;
                    font-weight: 600;
                    cursor: pointer;
                    white-space: nowrap;
                }
                .ra-tab-btn.active {
                    color: #FB923C;
                    border-bottom-color: #F97316;
                }
                .ra-tab-content {
                    flex: 1;
                    padding: 12px 18px;
                    overflow-y: auto;
                    min-height: 0;
                }
                .ra-tab-panel { display: none; height: 100%; }
                .ra-tab-panel.active { display: flex; flex-direction: column; gap: 10px; }

                /* Editores JSON */
                .ra-code-editor {
                    width: 100%;
                    flex: 1;
                    min-height: 180px;
                    padding: 12px;
                    border-radius: 8px;
                    border: 1px solid #334155;
                    background: #0B1120;
                    color: #E2E8F0;
                    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                    font-size: 12.5px;
                    line-height: 1.5;
                    resize: none;
                    tab-size: 2;
                }
                .ra-kv-table {
                    width: 100%;
                    border-collapse: collapse;
                    font-size: 12.5px;
                }
                .ra-kv-table th, .ra-kv-table td {
                    border: 1px solid var(--line, #334155);
                    padding: 5px 8px;
                    text-align: left;
                }
                .ra-kv-table input[type="text"] {
                    width: 100%;
                    border: none;
                    background: transparent;
                    color: inherit;
                    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                    font-size: 12.5px;
                    outline: none;
                }
                .ra-auth-grid {
                    display: grid;
                    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
                    gap: 10px;
                }
                .ra-field label {
                    display: block;
                    font-size: 11px;
                    font-weight: 700;
                    opacity: 0.75;
                    margin-bottom: 4px;
                }
                .ra-field input {
                    width: 100%;
                    padding: 7px 10px;
                    border-radius: 6px;
                    border: 1px solid var(--line, #334155);
                    background: var(--bg, #0f172a);
                    color: inherit;
                    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                    font-size: 12px;
                }

                /* Barra de respuesta */
                .ra-resp-bar {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    padding: 8px 18px;
                    border-bottom: 1px solid var(--line, #2d3748);
                    background: rgba(148, 163, 184, 0.04);
                    font-size: 12.5px;
                    gap: 12px;
                }
                .ra-resp-metrics {
                    display: flex;
                    align-items: center;
                    gap: 14px;
                }
                .ra-resp-body {
                    flex: 1;
                    padding: 12px 18px;
                    overflow: auto;
                    background: #0B1120;
                    color: #E2E8F0;
                    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                    font-size: 12.5px;
                    margin: 0;
                    white-space: pre-wrap;
                    word-break: break-word;
                }
                .ra-toolbar-row {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    gap: 8px;
                }
                .ra-mini-btn {
                    padding: 4px 10px;
                    border-radius: 6px;
                    border: 1px solid var(--line, #334155);
                    background: transparent;
                    color: inherit;
                    font-size: 12px;
                    cursor: pointer;
                }
                .ra-mini-btn:hover { background: rgba(148, 163, 184, 0.12); }
            `;
            document.head.appendChild(style);
        }

        if (!document.getElementById("runApiDialog")) {
            const dialog = document.createElement("dialog");
            dialog.id = "runApiDialog";
            dialog.innerHTML = `
                <div class="ra-shell">
                    <div class="ra-header">
                        <div class="ra-title-group">
                            <span class="ra-badge-postman">RUN API</span>
                            <strong id="raHeaderTitle" style="font-size:14px;">Cliente HTTP Integration Server</strong>
                            <small id="raTraceHint" class="muted-text" style="font-size:12px;"></small>
                        </div>
                        <button type="button" class="btn" id="btnCloseRunApi">Cerrar</button>
                    </div>

                    <div class="ra-url-bar">
                        <select id="raMethod" class="ra-method-select">
                            <option value="GET">GET</option>
                            <option value="POST">POST</option>
                            <option value="PUT">PUT</option>
                            <option value="PATCH">PATCH</option>
                            <option value="DELETE">DELETE</option>
                        </select>
                        <input type="text" id="raUrl" class="ra-url-input" placeholder="https://...">
                        <button type="button" id="btnRunApiSend" class="ra-send-btn">
                            <span>▶ Send</span>
                        </button>
                    </div>

                    <div class="ra-workspace">
                        <!-- PANEL SUPERIOR: REQUEST -->
                        <div class="ra-pane">
                            <div class="ra-tabs" id="raTabs">
                                <button type="button" class="ra-tab-btn active" data-ra-tab="body">Body (request)</button>
                                <button type="button" class="ra-tab-btn" data-ra-tab="headers">Headers</button>
                                <button type="button" class="ra-tab-btn" data-ra-tab="params">Params</button>
                                <button type="button" class="ra-tab-btn" data-ra-tab="auth">dt_authenticate</button>
                                <button type="button" class="ra-tab-btn" data-ra-tab="trace">Trazabilidad (info &amp; dt_*)</button>
                                <button type="button" class="ra-tab-btn" data-ra-tab="preview">Payload IS</button>
                            </div>

                            <div class="ra-tab-content">
                                <!-- TAB 1: BODY -->
                                <div class="ra-tab-panel active" id="raPanel-body">
                                    <div class="ra-toolbar-row">
                                        <small class="muted-text">JSON del campo <code>request</code></small>
                                        <button type="button" class="ra-mini-btn" id="btnRaFormatBody">Formatear JSON</button>
                                    </div>
                                    <textarea id="raBodyEditor" class="ra-code-editor" spellcheck="false"></textarea>
                                </div>

                                <!-- TAB 2: HEADERS -->
                                <div class="ra-tab-panel" id="raPanel-headers">
                                    <div class="ra-toolbar-row">
                                        <small class="muted-text">Headers enviados al servicio <code>runtimeAPI</code></small>
                                        <button type="button" class="ra-mini-btn" id="btnRaAddHeader">+ Agregar Header</button>
                                    </div>
                                    <table class="ra-kv-table">
                                        <thead><tr><th style="width:32px;"></th><th>Key</th><th>Value</th><th style="width:36px;"></th></tr></thead>
                                        <tbody id="raHeadersBody"></tbody>
                                    </table>
                                </div>

                                <!-- TAB 3: PARAMS -->
                                <div class="ra-tab-panel" id="raPanel-params">
                                    <div class="ra-toolbar-row">
                                        <small class="muted-text">Query / Path <code>params</code></small>
                                        <button type="button" class="ra-mini-btn" id="btnRaAddParam">+ Agregar Param</button>
                                    </div>
                                    <table class="ra-kv-table">
                                        <thead><tr><th style="width:32px;"></th><th>Key</th><th>Value</th><th style="width:36px;"></th></tr></thead>
                                        <tbody id="raParamsBody"></tbody>
                                    </table>
                                </div>

                                <!-- TAB 4: dt_authenticate -->
                                <div class="ra-tab-panel" id="raPanel-auth">
                                    <small class="muted-text">Campos de <code>dt_authenticate</code> (se sincronizan con el payload de trazabilidad y headers)</small>
                                    <div class="ra-auth-grid">
                                        <div class="ra-field">
                                            <label for="raAuthToken">dt_authenticate / token</label>
                                            <input type="text" id="raAuthToken" placeholder="Bearer eyJ...">
                                        </div>
                                        <div class="ra-field">
                                            <label for="raAuthIdentity">dt_authenticate / identity_session_token</label>
                                            <input type="text" id="raAuthIdentity" placeholder="eyJ...">
                                        </div>
                                        <div class="ra-field">
                                            <label for="raAuthSessionId">dt_authenticate / sessionId</label>
                                            <input type="text" id="raAuthSessionId">
                                        </div>
                                        <div class="ra-field">
                                            <label for="raAuthConsumerReqId">dt_authenticate / consumerRequestId</label>
                                            <input type="text" id="raAuthConsumerReqId">
                                        </div>
                                    </div>
                                </div>

                                <!-- TAB 5: TRAZABILIDAD & CANÓNICO dt_* -->
                                <div class="ra-tab-panel" id="raPanel-trace">
                                    <div class="ra-auth-grid">
                                        <div class="ra-field"><label>apiName</label><input type="text" id="raInfoApiName"></div>
                                        <div class="ra-field"><label>operation</label><input type="text" id="raInfoOperation"></div>
                                        <div class="ra-field"><label>buildingBlock (dt_*)</label><input type="text" id="raInfoBlock"></div>
                                        <div class="ra-field"><label>product</label><input type="text" id="raInfoProduct"></div>
                                        <div class="ra-field"><label>sessionDialogueIdentification</label><input type="text" id="raInfoSession"></div>
                                        <div class="ra-field"><label>processInstanceId</label><input type="text" id="raInfoInstance"></div>
                                    </div>
                                    <div class="ra-toolbar-row" style="margin-top:4px;">
                                        <small class="muted-text">Documento canónico <code>dt_*</code> (incluye <code>dt_ContextoTransaccional</code>)</small>
                                        <button type="button" class="ra-mini-btn" id="btnRaFormatDt">Formatear JSON</button>
                                    </div>
                                    <textarea id="raDtEditor" class="ra-code-editor" style="min-height:130px;" spellcheck="false"></textarea>
                                </div>

                                <!-- TAB 6: PREVIEW PAYLOAD IS -->
                                <div class="ra-tab-panel" id="raPanel-preview">
                                    <small class="muted-text">Payload exacto que se enviará por POST a <code>/rad/endpoints:api/runtimeAPI</code> (sin <code>uuid</code> ni <code>status</code>)</small>
                                    <pre id="raPreviewJson" class="ra-resp-body" style="border-radius:8px; border:1px solid #334155;"></pre>
                                </div>
                            </div>
                        </div>

                        <!-- PANEL INFERIOR: RESPONSE -->
                        <div class="ra-pane">
                            <div class="ra-resp-bar">
                                <strong>Response</strong>
                                <div class="ra-resp-metrics">
                                    <span id="raRespStatus" class="pill info">Sin ejecutar</span>
                                    <span id="raRespTime" class="muted-text">— ms</span>
                                    <span id="raRespSize" class="muted-text">— B</span>
                                    <button type="button" class="ra-mini-btn" id="btnRaCopyResp">Copiar Response</button>
                                </div>
                            </div>
                            <pre id="raResponseOutput" class="ra-resp-body">Presiona "▶ Send" para ejecutar la petición a través de Integration Server…</pre>
                        </div>
                    </div>
                </div>
            `;
            document.body.appendChild(dialog);
            bindModalEvents(dialog);
        }
    }

    function bindModalEvents(dialog) {
        $("#btnCloseRunApi").addEventListener("click", () => dialog.close());
        dialog.addEventListener("click", (e) => {
            if (e.target === dialog) dialog.close();
        });

        // Cambio de pestañas
        $("#raTabs").addEventListener("click", (e) => {
            const btn = e.target.closest("[data-ra-tab]");
            if (!btn) return;
            activeReqTab = btn.dataset.raTab;
            $$("#raTabs .ra-tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
            $$(".ra-tab-panel").forEach((p) => p.classList.toggle("active", p.id === `raPanel-${activeReqTab}`));
            if (activeReqTab === "preview") refreshPreview();
        });

        $("#btnRaAddHeader").addEventListener("click", () => addKvRow("#raHeadersBody", "", ""));
        $("#btnRaAddParam").addEventListener("click", () => addKvRow("#raParamsBody", "", ""));

        $("#btnRaFormatBody").addEventListener("click", () => formatEditor("#raBodyEditor"));
        $("#btnRaFormatDt").addEventListener("click", () => formatEditor("#raDtEditor"));

        $("#btnRaCopyResp").addEventListener("click", (e) => {
            copyToClipboard($("#raResponseOutput").textContent, e.currentTarget);
        });

        // Eliminar filas en tablas Key-Value
        dialog.addEventListener("click", (e) => {
            const del = e.target.closest("[data-ra-del-row]");
            if (del) del.closest("tr")?.remove();
        });

        $("#btnRunApiSend").addEventListener("click", sendRuntimeApi);
    }

    function formatEditor(selector) {
        const el = $(selector);
        try {
            el.value = JSON.stringify(JSON.parse(el.value), null, 2);
        } catch (err) {
            alert("JSON inválido: " + err.message);
        }
    }

    function addKvRow(tbodySelector, key = "", value = "", checked = true) {
        const tbody = $(tbodySelector);
        const tr = document.createElement("tr");
        tr.innerHTML = `
            <td style="text-align:center;"><input type="checkbox" ${checked ? "checked" : ""}></td>
            <td><input type="text" class="ra-kv-key" value="${escapeHtml(key)}" placeholder="Key"></td>
            <td><input type="text" class="ra-kv-val" value="${escapeHtml(value)}" placeholder="Value"></td>
            <td style="text-align:center;"><button type="button" class="ra-mini-btn" data-ra-del-row title="Quitar">✕</button></td>
        `;
        tbody.appendChild(tr);
    }

    function readKvTable(tbodySelector) {
        const obj = {};
        $$(`${tbodySelector} tr`).forEach((tr) => {
            const enabled = tr.querySelector('input[type="checkbox"]')?.checked;
            const k = tr.querySelector(".ra-kv-key")?.value.trim();
            const v = tr.querySelector(".ra-kv-val")?.value ?? "";
            if (enabled && k) obj[k] = v;
        });
        return obj;
    }

    /* ----------------------------------------------------------
       2. CORRELACIÓN DE TRAZABILIDAD (dt_*, dt_authenticate, contexto)
       ---------------------------------------------------------- */
    async function loadTraceabilityForRecord(record) {
        const dtName = (record.buildingBlock && record.buildingBlock !== "(sin bloque)")
            ? (record.buildingBlock.startsWith("dt_") ? record.buildingBlock : `dt_${record.buildingBlock}`)
            : "dt_proceso";

        let dtAuthenticate = {
            token: "",
            identity_session_token: "",
            sessionId: "",
            consumerRequestId: "",
        };

        let dtContexto = {
            processDefinitionName: "",
            txStartDate: "",
            product: record.product || "",
            taskId: "",
            sessionDialogueIdentification: record.sessionId || "",
            customProcessInstanceId: "",
            processInstanceID: record.processInstanceId || "",
            txId: dtName,
            stepId: record.stepId || "",
        };

        let dtCanonical = {
            dt_ContextoTransaccional: dtContexto,
            dt_authenticate: dtAuthenticate,
        };

        if (!record.sessionId) {
            return { dtName, dtCanonical, dtAuthenticate, dtContexto, source: "Datos base del drawer" };
        }

        try {
            // 1. Obtener mensajes webhook de la sesión para encontrar el taskId correlacionado
            let messages = (state.webhook?.sessionId === record.sessionId && state.webhook?.messages?.length)
                ? state.webhook.messages
                : (await getWebhookMessages(record.sessionId)).map(normalizeWebhookMessage);

            const sameInstance = messages.filter((m) => m.processInstanceId === record.processInstanceId);
            const pool = sameInstance.length ? sameInstance : messages;
            const msgWithTask = [...pool].reverse().find((m) => m.taskId);
            const anyMsg = pool[pool.length - 1];

            if (anyMsg) {
                dtContexto.processDefinitionName = anyMsg.processName || dtContexto.processDefinitionName;
                dtContexto.customProcessInstanceId = anyMsg.customProcessInstanceId || "";
                dtContexto.txStartDate = anyMsg.startTime || "";
                dtContexto.taskId = msgWithTask?.taskId || "";
            }

            // 2. Si hay taskId, consultar getTaskData para recuperar dt_* y dt_authenticate reales
            if (msgWithTask?.taskId) {
                const td = await getTaskData(msgWithTask.taskId);
                const root = td?.TaskData || td?.taskData || td?.results?.[0]?.TaskData || td?.results?.[0] || td;

                // Buscar recursivamente dt_authenticate y el documento dt_*
                const foundDtKey = Object.keys(root || {}).find((k) =>
                    /^dt_/i.test(k) && k !== "dt_ContextoTransaccional" && k !== "dt_authenticate"
                );
                const innerDoc = foundDtKey ? root[foundDtKey] : root;

                if (innerDoc && typeof innerDoc === "object") {
                    dtCanonical = { ...innerDoc };
                    if (innerDoc.dt_authenticate) {
                        dtAuthenticate = { ...dtAuthenticate, ...innerDoc.dt_authenticate };
                    }
                    if (innerDoc.dt_ContextoTransaccional) {
                        dtContexto = { ...dtContexto, ...innerDoc.dt_ContextoTransaccional };
                    }
                    return {
                        dtName: foundDtKey || dtName,
                        dtCanonical,
                        dtAuthenticate,
                        dtContexto,
                        source: `Correlacionado con getTaskData (taskId: ${msgWithTask.taskId})`,
                    };
                }
            }
        } catch (err) {
            console.warn("[RUN-API] No se pudo enriquecer desde TaskData:", err);
        }

        return { dtName, dtCanonical, dtAuthenticate, dtContexto, source: "Reconstruido desde contexto del drawer" };
    }

    /* ----------------------------------------------------------
       3. ARMAR PAYLOAD PARA /rad/endpoints:api/runtimeAPI
       ---------------------------------------------------------- */
    function buildRuntimePayload() {
        const method = $("#raMethod").value;
        const apiUrl = $("#raUrl").value.trim();
        const customHeaders = readKvTable("#raHeadersBody");
        const params = readKvTable("#raParamsBody");

        let parsedRequest = {};
        const rawBody = $("#raBodyEditor").value.trim();
        if (rawBody) {
            parsedRequest = JSON.parse(rawBody);
        }

        // Los campos de autenticación se envían dentro del documento "headers"
        // (se elimina dt_authenticate del root para no tener dos documentos dt_*)
        const authFields = {
            token: $("#raAuthToken").value.trim(),
            identity_session_token: $("#raAuthIdentity").value.trim(),
            sessionId: $("#raAuthSessionId").value.trim(),
            consumerRequestId: $("#raAuthConsumerReqId").value.trim(),
        };

        const headers = {
            ...customHeaders,
            ...Object.fromEntries(Object.entries(authFields).filter(([, v]) => v !== "")),
        };

        let dtContent = {};
        const rawDt = $("#raDtEditor").value.trim();
        if (rawDt) {
            dtContent = JSON.parse(rawDt);
        }
        // Limpiamos dt_authenticate duplicado si venía en el editor
        delete dtContent.dt_authenticate;

        const apiNameVal = $("#raInfoApiName").value.trim();
        const operationVal = $("#raInfoOperation").value.trim();
        const buildingBlockVal = $("#raInfoBlock").value.trim();
        const productVal = $("#raInfoProduct").value.trim();
        const sessionVal = $("#raInfoSession").value.trim();
        const instanceVal = $("#raInfoInstance").value.trim();

        const dtKey = buildingBlockVal
            ? (buildingBlockVal.startsWith("dt_") ? buildingBlockVal : `dt_${buildingBlockVal}`)
            : (currentCtx?.dtName || "dt_proceso");

        // Objeto info (sin uuid ni status)
        const info = {
            apiName: apiNameVal,
            api: apiUrl,
            operation: operationVal,
            method,
            buildingBlock: buildingBlockVal,
            product: productVal,
            sessionDialogueIdentification: sessionVal,
            processInstanceId: instanceVal,
            contextoTransaccional: dtContent.dt_ContextoTransaccional || {},
        };

        // Payload final: cumple la firma IS (headers, request, info, params)
        // y deja únicamente UN documento dt_* en el root
        return {
            headers,
            request: parsedRequest,
            info,
            params,
            apiName: apiNameVal,
            api: apiUrl,
            operation: operationVal,
            method,
            buildingBlock: buildingBlockVal,
            product: productVal,
            sessionDialogueIdentification: sessionVal,
            processInstanceId: instanceVal,
            [dtKey]: dtContent,
        };
    }

    function refreshPreview() {
        const out = $("#raPreviewJson");
        try {
            out.textContent = JSON.stringify(buildRuntimePayload(), null, 2);
        } catch (err) {
            out.textContent = "Error al construir el payload (revisa el JSON en Body o Trazabilidad):\n" + err.message;
        }
    }

    /* ----------------------------------------------------------
       4. ABRIR MODAL Y PRECARGAR DATOS DEL DRAWER
       ---------------------------------------------------------- */
    async function open({ record, response = null, requestBody = null }) {
        if (!record) return;
        ensureModal();

        const dialog = $("#runApiDialog");
        currentCtx = { record, response, requestBody };

        // Reset UI
        $("#raHeaderTitle").textContent = `${apiName(record)} · Ambiente ${state.env}`;
        $("#raTraceHint").textContent = "Cargando dt_authenticate y canónico dt_*…";
        $("#raMethod").value = ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(record.method) ? record.method : "POST";
        $("#raUrl").value = record.api || "";

        // Body (request)
        if (requestBody) {
            try {
                const obj = typeof requestBody === "string" ? JSON.parse(requestBody) : requestBody;
                $("#raBodyEditor").value = JSON.stringify(obj, null, 2);
            } catch {
                $("#raBodyEditor").value = String(requestBody);
            }
        } else {
            $("#raBodyEditor").value = "{}";
        }

        // Params desde query string de la URL si existen
        $("#raParamsBody").innerHTML = "";
        try {
            const parsedUrl = new URL(record.api);
            parsedUrl.searchParams.forEach((v, k) => addKvRow("#raParamsBody", k, v, true));
        } catch { /* URL sin query params */ }
        if (!$("#raParamsBody").children.length) addKvRow("#raParamsBody", "", "", true);

        // Metadatos fijos del drawer (sin uuid ni status)
        $("#raInfoApiName").value = (response && response.apiName) || record.type || "";
        $("#raInfoOperation").value = apiName(record);
        $("#raInfoBlock").value = record.buildingBlock || "";
        $("#raInfoProduct").value = record.product || "";
        $("#raInfoSession").value = record.sessionId || "";
        $("#raInfoInstance").value = record.processInstanceId || "";

        // Reset Response
        $("#raRespStatus").className = "pill info";
        $("#raRespStatus").textContent = "Listo";
        $("#raRespTime").textContent = "— ms";
        $("#raRespSize").textContent = "— B";
        $("#raResponseOutput").textContent = 'Presiona "▶ Send" para ejecutar la petición a través de Integration Server…';

        if (!dialog.open) dialog.showModal();

        // Cargar trazabilidad (dt_authenticate + dt_*) en segundo plano
        const trace = await loadTraceabilityForRecord(record);
        currentCtx = { ...currentCtx, ...trace };

        $("#raTraceHint").textContent = trace.source;
        $("#raAuthToken").value = trace.dtAuthenticate.token || "";
        $("#raAuthIdentity").value = trace.dtAuthenticate.identity_session_token || "";
        $("#raAuthSessionId").value = trace.dtAuthenticate.sessionId || "";
        $("#raAuthConsumerReqId").value = trace.dtAuthenticate.consumerRequestId || "";
        $("#raDtEditor").value = JSON.stringify(trace.dtCanonical, null, 2);

        // Precargar Headers con Content-Type y los campos de dt_authenticate
        $("#raHeadersBody").innerHTML = "";
        addKvRow("#raHeadersBody", "Content-Type", "application/json", true);
        if (trace.dtAuthenticate.token) {
            addKvRow("#raHeadersBody", "Authorization", trace.dtAuthenticate.token, true);
        }
        if (trace.dtAuthenticate.identity_session_token) {
            addKvRow("#raHeadersBody", "identity_session_token", trace.dtAuthenticate.identity_session_token, true);
        }
        if (trace.dtAuthenticate.sessionId) {
            addKvRow("#raHeadersBody", "sessionId", trace.dtAuthenticate.sessionId, true);
        }
        if (trace.dtAuthenticate.consumerRequestId) {
            addKvRow("#raHeadersBody", "consumerRequestId", trace.dtAuthenticate.consumerRequestId, true);
        }

        if (activeReqTab === "preview") refreshPreview();
    }

    /* ----------------------------------------------------------
       5. EJECUTAR PETICIÓN CONTRA /rad/endpoints:api/runtimeAPI
       ---------------------------------------------------------- */
    async function sendRuntimeApi() {
        const sendBtn = $("#btnRunApiSend");
        const statusEl = $("#raRespStatus");
        const timeEl = $("#raRespTime");
        const sizeEl = $("#raRespSize");
        const outEl = $("#raResponseOutput");

        let payload;
        try {
            payload = buildRuntimePayload();
        } catch (err) {
            statusEl.className = "pill bad";
            statusEl.textContent = "JSON Inválido";
            outEl.textContent = "Corrige el formato JSON antes de enviar:\n" + err.message;
            return;
        }

        const url = currentEnvironment().host + RUN_API_CONFIG.endpoint;
        const started = performance.now();

        sendBtn.disabled = true;
        sendBtn.innerHTML = "<span>Enviando…</span>";
        statusEl.className = "pill warn";
        statusEl.textContent = "Ejecutando…";
        outEl.textContent = `POST ${url}\nEsperando respuesta de Integration Server…`;
        Loader.start();

        try {
            const headers = {
                "Content-Type": "application/json",
                "Accept": "application/json",
            };
            if (RUN_API_CONFIG.useAuth) {
                headers.Authorization = buildAuthHeader();
            }

            const resp = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
            });

            const elapsed = Math.round(performance.now() - started);
            const rawText = await resp.text();
            const bytes = new Blob([rawText]).size;

            timeEl.textContent = `${elapsed} ms`;
            sizeEl.textContent = bytes >= 1024 ? `${(bytes / 1024).toFixed(2)} KB` : `${bytes} B`;

            let parsed = null;
            try { parsed = JSON.parse(rawText); } catch { /* texto plano */ }

            // Extraer el campo "response" de la salida de Integration Server si existe
            const displayData = parsed?.response !== undefined ? parsed.response : (parsed ?? rawText);
            const httpCode = parsed?.status || parsed?.response?.status || resp.status;

            statusEl.className = `pill ${statusClass(Number(httpCode) || resp.status)}`;
            statusEl.textContent = `HTTP ${httpCode}`;

            outEl.textContent = typeof displayData === "object"
                ? JSON.stringify(displayData, null, 2)
                : String(displayData);
        } catch (err) {
            statusEl.className = "pill bad";
            statusEl.textContent = "Error de red";
            outEl.textContent = `No se pudo contactar a ${url}:\n${err.message}`;
        } finally {
            Loader.stop();
            sendBtn.disabled = false;
            sendBtn.innerHTML = "<span>▶ Send</span>";
        }
    }

    return { open };
})();
