const drawer = document.getElementById("drawer");
let isResizing = false;

document.addEventListener("mousedown", (e) => {
    const resizer = e.target.closest(".drawer-resizer");
    if (!resizer || !drawer) return;

    isResizing = true;
    drawer.classList.add("is-resizing");
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none"; // Evita seleccionar texto al arrastrar
    e.preventDefault();
});

document.addEventListener("mousemove", (e) => {
    if (!isResizing || !drawer) return;

    const newWidth = document.documentElement.clientWidth - e.clientX;
    const minWidth = 340;
    const maxWidth = Math.floor(document.documentElement.clientWidth * 0.85); // Hasta 85% del ancho

    if (newWidth >= minWidth && newWidth <= maxWidth) {
        drawer.style.width = `${newWidth}px`;
        drawer.style.maxWidth = "none"; // Sobrescribe si el CSS tenía un max-width fijo
    }
});

document.addEventListener("mouseup", () => {
    if (!isResizing) return;
    isResizing = false;
    drawer?.classList.remove("is-resizing");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
});

/** Copia texto al portapapeles (soporta HTTPS y entornos HTTP / file://) y da feedback en el botón */
async function copyToClipboard(text, triggerBtn = null) {
    if (!text) return;

    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
        } else {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            document.execCommand("copy");
            textarea.remove();
        }

        if (triggerBtn) {
            const originalHtml = triggerBtn.innerHTML;
            triggerBtn.innerHTML = 'Copiado ✓';
            triggerBtn.disabled = true;
            setTimeout(() => {
                triggerBtn.innerHTML = originalHtml;
                triggerBtn.disabled = false;
            }, 1500);
        }
    } catch (err) {
        console.error("[COPY] Error al copiar al portapapeles:", err);
    }
}