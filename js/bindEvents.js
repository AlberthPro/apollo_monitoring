"use strict";
const { $$, showTab, $, togglePause, applyConfig, clearData, backToLive, toggleErrorsPanel, state, pollBusinessApi, renderActiveTab, openDetail, sortByColumn, setStatusFilter, debounce, exportTransactionsCsv, loadMoreTransactions, searchWebhook, setWebhookFilter, handleWebhookClick, closeDetail, openDirectBpmFromTransaction, searchById } = require("./app");

export function bindEvents() {
  $$(".tab-button").forEach((button) => button.addEventListener("click", () => showTab(button.dataset.tab)));

  $("#btnPause").addEventListener("click", togglePause); // Dentro de bindEvents() en app.js:
  const toggleConfigSidebar = (forceState) => {
    const panel = $("#configPanel");
    const backdrop = $("#configBackdrop");
    const isOpen = typeof forceState === "boolean" ? forceState : !panel.classList.contains("open");
    panel.classList.toggle("open", isOpen);
    backdrop.classList.toggle("open", isOpen);
  };

  $("#btnConfig").addEventListener("click", () => toggleConfigSidebar());
  $("#btnCloseConfig")?.addEventListener("click", () => toggleConfigSidebar(false));
  $("#configBackdrop")?.addEventListener("click", () => toggleConfigSidebar(false));
  $("#btnApply").addEventListener("click", applyConfig);
  $("#btnClear").addEventListener("click", clearData);
  $("#btnToday").addEventListener("click", backToLive);

  // Cambiar de ambiente aplica de inmediato (limpia los datos y vuelve a consultar)
  $$(".env-btn").forEach((button) => button.addEventListener("click", () => {
    $$(".env-btn").forEach((b) => b.classList.toggle("active", b === button));
    applyConfig();
  }));

  // Tablero: KPI de errores y su panel
  $("#kpiErrorsCard").addEventListener("click", () => toggleErrorsPanel());
  $("#kpiErrorsCard").addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleErrorsPanel();
    }
  });

  // Botón Refresh en la esquina superior derecha de la gráfica de tiempos
  $("#btnRefreshHistogram")?.addEventListener("click", async () => {
    const btn = $("#btnRefreshHistogram");
    if (btn) btn.disabled = true;

    try {
      // Si está en modo en vivo, fuerza una consulta inmediata de nuevos registros al API
      if (!state.historyDate) {
        clearTimeout(state.pollTimer);
        await pollBusinessApi();
      }
      // Fuerza el redibujado de la gráfica y la tabla con los datos actuales en memoria
      renderActiveTab();
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Dentro de bindEvents()
  document.addEventListener("visibilitychange", () => {
    // Si el usuario vuelve a la pestaña y no está en pausa ni en modo histórico,
    // dispara una consulta inmediata sin esperar al timer dormido
    if (!document.hidden && !state.paused && !state.historyDate) {
      clearTimeout(state.pollTimer);
      pollBusinessApi();
    }
  });

  $("#searchTableBody").addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-id]");
    if (row) openDetail(row.dataset.id);
  });

  $("#btnCloseErrors").addEventListener("click", () => toggleErrorsPanel(false));
  $("#errorsHeader").addEventListener("click", (event) => {
    const th = event.target.closest("th[data-sort]");
    if (th) sortByColumn(state.errorSort, th.dataset.sort);
  });
  $("#errorsBody").addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-id]");
    if (row) openDetail(row.dataset.id);
  });

  // Transacciones
  $$(".chip[data-status]").forEach((chip) => chip.addEventListener("click", () => setStatusFilter(chip)));

  // Filtros de columna tipo Excel (Transacciones y Tiempos)
  const filterInputIds = [
    "#inputFilterText",
  ];

  filterInputIds.forEach((selector) => {
    const input = $(selector);
    if (!input) return;

    // 1. Mientras escribe (espera 300ms)
    input.addEventListener("input", debounce(renderActiveTab, 300));

    // 2. Al presionar Enter: filtra de inmediato y cierra el desplegable (si está dentro de uno)
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        renderActiveTab();
        const dropdown = input.closest(".show");
        if (dropdown) dropdown.classList.remove("show");
      }
    });

    // 3. Al quitar el foco (blur) o confirmar cambio: filtra de inmediato
    input.addEventListener("blur", renderActiveTab);
    input.addEventListener("change", renderActiveTab);

    // Evita que hacer clic dentro del input dispare el ordenamiento del <th>
    input.addEventListener("click", (event) => event.stopPropagation());
  });

  $("#selectBlock").addEventListener("change", renderActiveTab);
  $("#btnExport").addEventListener("click", exportTransactionsCsv);
  $("#btnLoadMoreTransactions").addEventListener("click", loadMoreTransactions);


  $("#transactionsBody").addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-id]");
    if (row) openDetail(row.dataset.id);
  });

  // Webhook
  $("#btnWebhookSearch").addEventListener("click", () => searchWebhook());
  $("#inputWebhookSession").addEventListener("keydown", (event) => {
    if (event.key === "Enter") searchWebhook();
  });
  $$("[data-webhook-filter]").forEach((chip) => chip.addEventListener("click", () => setWebhookFilter(chip.dataset.webhookFilter)));
  $("#tab-webhook").addEventListener("click", handleWebhookClick);
  $("#screenDialogBody").addEventListener("click", handleWebhookClick);
  $("#btnCloseDialog").addEventListener("click", () => $("#screenDialog").close());
  $("#screenDialog").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) event.currentTarget.close(); // clic en el fondo
  });

  // Panel lateral (#drawer): colapsar JSON, copiar JSON, copiar sessionDialog e ir a Webhook
  $("#drawer").addEventListener("click", (event) => {
    // 1. Controles individuales ▼ / ▶ del árbol JSON
    const toggleBtn = event.target.closest(".j-toggle");
    if (toggleBtn) {
      const fold = toggleBtn.closest(".j-fold");
      const isCollapsed = fold.classList.toggle("is-collapsed");
      toggleBtn.textContent = isCollapsed ? "▶" : "▼";
      return;
    }

    // 2. Botones de la barra superior del JSON (Copy / Expandir / Colapsar)
    const cmdBtn = event.target.closest("[data-j-cmd]");
    if (cmdBtn) {
      const wrap = cmdBtn.closest(".json-console-wrap");
      const cmd = cmdBtn.dataset.jCmd;

      if (cmd === "copy") {
        const rawJson = wrap?.dataset.rawJson || wrap?.querySelector("pre")?.textContent || "";
        copyToClipboard(rawJson, cmdBtn);
        return;
      }

      const expand = cmd === "expand";
      wrap.querySelectorAll(".j-fold").forEach((fold, idx) => {
        const shouldCollapse = !expand && idx > 0;
        fold.classList.toggle("is-collapsed", shouldCollapse);
        const btn = fold.querySelector(":scope > .j-toggle");
        if (btn) btn.textContent = shouldCollapse ? "▶" : "▼";
      });
      return;
    }

    // 3. Copiar identificadores como sessionDialog
    const copyBtn = event.target.closest("[data-copy-text]");
    if (copyBtn) {
      copyToClipboard(copyBtn.dataset.copyText, copyBtn);
      return;
    }

    // 4. Botón "Ver mensajes webhook"
    const webhookBtn = event.target.closest("[data-webhook-session]");
    if (webhookBtn) {
      closeDetail();
      showTab("webhook");
      searchWebhook(webhookBtn.dataset.webhookSession);
      return;
    }

    // 5. NUEVO: Botón directo "Ver instancia BPM"
    const directBpmBtn = event.target.closest("[data-direct-bpm-session]");
    if (directBpmBtn) {
      openDirectBpmFromTransaction(
        directBpmBtn.dataset.directBpmSession,
        directBpmBtn.dataset.directBpmInstance
      );
      return;
    }
    // 6. NUEVO: Botón "Run API" (modal tipo Postman)
    const runApiTrigger = event.target.closest("[data-open-run-api]");
    if (runApiTrigger && window._lastDrawerApiContext) {
      RunApiModal.open(window._lastDrawerApiContext);
      return;
    }
  });

  // Búsqueda
  $("#btnSearch").addEventListener("click", searchById);
  $("#inputSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") searchById();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDetail();
  });
}
