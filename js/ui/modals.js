import { el, clear } from "../core/utils/dom.js";
import { state } from "../core/state.js";
import { safeJson } from "../core/utils/message-data.js";

export function openModal(root, options = {}) {
  const backdrop = el("div", { className: "modal-backdrop" });
  const modal = el("div", { className: "modal " + (options.className || "") });
  const header = el("div", { className: "modal-header" });
  header.appendChild(el("h2", { textContent: options.title || "" }));
  const closeButton = el("button", { className: "icon-btn", textContent: "×", title: "Close" });
  header.appendChild(closeButton);
  const body = el("div", { className: "modal-body" });
  if (options.body) body.appendChild(options.body);
  const footer = el("div", { className: "modal-footer" });
  if (options.footer) footer.appendChild(options.footer);
  modal.appendChild(header);
  modal.appendChild(body);
  if (options.footer) modal.appendChild(footer);
  backdrop.appendChild(modal);
  root.appendChild(backdrop);

  function close() {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  }
  function onKey(event) {
    if (event.key === "Escape") close();
  }
  closeButton.addEventListener("click", close);
  backdrop.addEventListener("mousedown", (event) => { if (event.target === backdrop) close(); });
  document.addEventListener("keydown", onKey);
  return { backdrop, modal, body, footer, close };
}

export function openHelp(root, handlers = {}) {
  const body = el("div");
  const sections = [
    ["What this panel does", "Cross Messaging lists messages sent between pages, frames, workers, and windows, and lets you inspect or resend them."],
    ["Quick start", [
      "Click the Cross Messaging toolbar icon. The panel opens beside the page in Split View.",
      "Interact with the page; each captured message appears in the left pane with a message number (1, 2, …), its direction, and its full URL. Click the ID header to switch newest-first and oldest-first.",
      "Click a message to see only its payload on the right, with the stack trace of the send underneath.",
      "Use Resend to send the edited message again."
    ]],
    ["Stack traces", "Port, broadcast, worker, and service-worker sends record the JavaScript caller stack. Incoming deliveries are matched to the outgoing send on the same channel. Frames appear as a caller tree: the outer caller is the parent, and each nested call is indented under it with --. Click any frame to open its exact file, line, and column; hover it to see the location. window.postMessage cannot be wrapped without changing event.source, so for those deliveries the panel says the caller stack is unavailable."],
    ["Privacy", "Everything stays on this machine. The extension makes no network requests and collects no analytics."]
  ];
  for (const [title, content] of sections) {
    const section = el("div", { className: "help-section" });
    section.appendChild(el("h3", { textContent: title }));
    if (Array.isArray(content)) {
      const ul = el("ul");
      for (const item of content) ul.appendChild(el("li", { textContent: item }));
      section.appendChild(ul);
    } else {
      section.appendChild(el("p", { textContent: content }));
    }
    body.appendChild(section);
  }
  const footer = el("div", { style: { display: "flex", gap: "6px", width: "100%", justifyContent: "flex-start" } });
  const exportButton = el("button", { className: "btn", textContent: "Export" });
  const importButton = el("button", { className: "btn", textContent: "Import" });
  const clearButton = el("button", { className: "btn", textContent: "Clear" });
  const openDemo = el("button", { className: "text-btn", textContent: "Open demo panel" });
  footer.appendChild(exportButton);
  footer.appendChild(importButton);
  footer.appendChild(clearButton);
  footer.appendChild(openDemo);
  const modal = openModal(root, { title: "Help", body, footer });
  exportButton.addEventListener("click", () => handlers.onExport && handlers.onExport());
  importButton.addEventListener("click", () => handlers.onImport && handlers.onImport());
  clearButton.addEventListener("click", () => handlers.onClear && handlers.onClear());
  openDemo.addEventListener("click", () => {
    const url = new URL("panel.html?demo=1", location.href).href;
    if (globalThis.chrome && chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
    else window.open(url, "_blank", "noopener");
  });
  return modal;
}

export function confirmDialog(root, options = {}) {
  return new Promise((resolve) => {
    const body = el("div");
    body.appendChild(el("p", { textContent: options.message || "Are you sure?", style: { margin: "4px 0", color: "var(--text-dim)" } }));
    if (options.detail) body.appendChild(el("p", { textContent: options.detail, style: { margin: "4px 0", color: "var(--text-faint)", fontSize: "10.5px" } }));
    const footer = el("div");
    const cancel = el("button", { className: "btn", textContent: "Cancel" });
    const confirm = el("button", { className: "btn btn-primary", textContent: options.confirmText || "Confirm" });
    footer.appendChild(cancel);
    footer.appendChild(confirm);
    const modal = openModal(root, { title: options.title || "Confirm", body, footer });
    cancel.addEventListener("click", () => { modal.close(); resolve(false); });
    confirm.addEventListener("click", () => { modal.close(); resolve(true); });
    setTimeout(() => confirm.focus(), 0);
  });
}

export function exportCapture() {
  const payload = {
    format: "cross-messaging-capture",
    version: 1,
    exportedAt: new Date().toISOString(),
    messages: state.messages,
    frames: state.frames,
    tabs: state.tabs
  };
  return safeJson(payload, 2);
}