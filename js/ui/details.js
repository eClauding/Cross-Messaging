import { state, selectedMessage, isStarred, selectMessage, frameForKey, visibleMessages } from "../core/state.js";
import { el, clear, $ } from "../core/utils/dom.js";
import {
  channelLabel, formatClock, formatFullTime, formatBytes, safeJson, messagePreview,
  editablePayload, inferMode, rawDump, targetOriginLabel, shortOrigin, messageUrl
} from "../core/utils/message-data.js";
import { descriptorLabel, pathLabel, frameDisplayName, frameShortUrl, shortUrl } from "../core/utils/frames.js";
import { canSend, routeDescription } from "../messaging/commands.js";

let lastId = null;
let dirty = false;
let currentTab = "payload";

export function initDetails(elements, handlers = {}) {
  for (const button of document.querySelectorAll("#editor-tabs .tab")) {
    button.addEventListener("click", () => {
      setEditorTab(button.dataset.editorTab);
    });
  }
  for (const button of document.querySelectorAll("#context-tabs .tab")) {
    button.addEventListener("click", () => {
      setContextTab(button.dataset.contextTab);
    });
  }
  elements.payloadEditor.addEventListener("input", () => {
    dirty = true;
    elements.editorStatus.textContent = "Edited — press Resend to send";
    elements.editorStatus.classList.remove("error");
    elements.editorSize.textContent = formatBytes(new TextEncoder().encode(elements.payloadEditor.value).length);
  });
  elements.payloadMode.addEventListener("change", () => {
    dirty = true;
    elements.editorStatus.textContent = "Mode: " + elements.payloadMode.value;
    elements.editorStatus.classList.remove("error");
  });
  if (elements.formatBtn) {
    elements.formatBtn.addEventListener("click", () => {
      try {
        const value = JSON.parse(elements.payloadEditor.value);
        elements.payloadEditor.value = JSON.stringify(value, null, 2);
        elements.editorStatus.textContent = "Formatted JSON";
        elements.editorStatus.classList.remove("error");
      } catch (error) {
        elements.editorStatus.textContent = "Invalid JSON: " + error.message;
        elements.editorStatus.classList.add("error");
      }
    });
  }
  if (elements.copyEditorBtn) {
    elements.copyEditorBtn.addEventListener("click", () => handlers.onCopy && handlers.onCopy(elements.payloadEditor.value));
  }
  if (elements.openFrameBtn) {
    elements.openFrameBtn.addEventListener("click", () => {
      const message = selectedMessage();
      if (!message) return;
      const frame = frameForKey(message.frameKey) || (message.frame && frameForKey(String(message.tabId) + ":" + message.frameId));
      const url = frame && frame.url;
      if (url) handlers.onOpenUrl && handlers.onOpenUrl(url);
    });
  }
  if (elements.copyContextBtn) {
    elements.copyContextBtn.addEventListener("click", () => {
      const message = selectedMessage();
      if (!message) return;
      const pair = findPair(message);
      handlers.onCopy && handlers.onCopy(safeJson({ message, pair: pair ? pair.event : null, pairConfidence: pair ? pair.confidence : null }, 2));
    });
  }
}

export function renderDetails(elements, handlers = {}, options = {}) {
  const message = selectedMessage();
  const changed = message ? message.id !== lastId : lastId !== null;
  if (changed) {
    lastId = message ? message.id : null;
    dirty = false;
  }
  renderHeader(elements, message, handlers);
  if (!message) {
    elements.payloadEditor.value = "";
    elements.payloadEditor.disabled = true;
    elements.payloadEditor.placeholder = "Select a message on the left to see its contents.";
    elements.metaStrip.replaceChildren(el("span", { className: "meta-empty", textContent: "Message details will appear here." }));
    elements.rawView.textContent = "";
    elements.descriptorView.replaceChildren();
    elements.contextView.replaceChildren(el("div", { className: "pair-empty", textContent: "Select a message to see where it came from and where it went." }));
    elements.pairView.replaceChildren();
    elements.timelineView.replaceChildren();
    elements.editorStatus.textContent = "Select a message to inspect it";
    elements.editorStatus.classList.remove("error");
    elements.editorSize.textContent = "";
    renderStack(elements, null);
    return;
  }

  if (changed || options.force) {
    elements.payloadEditor.value = editablePayload(message);
    elements.payloadEditor.disabled = false;
    elements.payloadEditor.placeholder = "";
    elements.payloadMode.value = inferMode(message);
    elements.rawView.textContent = safeJson(message, 2);
    elements.descriptorView.replaceChildren(renderDescriptorView(message));
    elements.editorStatus.textContent = "Editable message";
    elements.editorStatus.classList.remove("error");
    elements.editorSize.textContent = formatBytes(message.size);
    dirty = false;
  } else {
    elements.rawView.textContent = safeJson(message, 2);
    elements.descriptorView.replaceChildren(renderDescriptorView(message));
    if (!dirty) {
      elements.payloadEditor.value = editablePayload(message);
      elements.payloadMode.value = inferMode(message);
      elements.editorSize.textContent = formatBytes(message.size);
    }
  }

  renderMeta(elements, message);
  renderContext(elements, message, handlers);
  renderPair(elements, message, handlers);
  renderTimeline(elements, message, handlers);
  renderStack(elements, message);
  setEditorTab(currentTab);
}

function stackFor(message) {
  if (Array.isArray(message.stack) && message.stack.length) {
    return { frames: message.stack, kind: message.stackKind || "initiator", matched: false };
  }
  if (message.direction !== "in") return { frames: [], kind: message.stackKind || "", matched: false, relation: "" };
  const time = Number(message.ts) || 0;
  let exact = null;
  let exactDistance = 2500;
  let recent = null;
  let recentDistance = 2500;
  for (const item of state.messages) {
    if (item === message || item.direction !== "out" || item.channel !== message.channel) continue;
    if (!Array.isArray(item.stack) || !item.stack.length) continue;
    const delta = Math.abs((Number(item.ts) || 0) - time);
    if (delta >= 2500) continue;
    if (String(item.preview || "") === String(message.preview || "")) {
      if (delta < exactDistance) {
        exact = item;
        exactDistance = delta;
      }
    } else if (delta < recentDistance) {
      recent = item;
      recentDistance = delta;
    }
  }
  const match = exact || recent;
  if (!match) return { frames: [], kind: message.stackKind || "", matched: false, relation: "" };
  return {
    frames: match.stack,
    kind: match.stackKind || "initiator",
    matched: true,
    relation: exact ? "exact" : "recent"
  };
}

function renderStack(elements, message) {
  if (!elements.stackView) return;
  if (!message) {
    elements.stackView.textContent = "Select a message to see its stack trace.";
    if (elements.stackHint) elements.stackHint.textContent = "";
    return;
  }
  const captured = stackFor(message);
  const frames = captured.frames;
  const kind = captured.kind;
  if (elements.stackHint) {
    elements.stackHint.title = "Click a frame to open its exact position. Hover a frame to see its file, line, and column.";
    elements.stackHint.textContent = captured.matched
      ? captured.relation === "recent"
        ? "Initiator stack from the most recent outgoing message on this channel"
        : "Initiator stack, matched from the outgoing send"
      : kind === "initiator"
        ? "Where this message was sent from"
        : kind === "receiver"
          ? "Window messages do not expose the sender's stack"
          : kind === "panel"
            ? "Sent from this panel"
            : frames.length ? "Captured call stack" : "No stack was captured for this message";
  }
  clear(elements.stackView);
  if (!frames.length) {
    elements.stackView.textContent = kind === "receiver"
      ? "The browser does not expose the caller stack for window.postMessage messages."
      : kind === "panel"
        ? "This message was sent from the Cross Messaging panel, so there is no page stack."
        : "No stack trace was captured for this message.";
    return;
  }
  const list = el("div", { className: "stack-frames" });
  /*
   * Error.stack lists the innermost call first. Reverse it so the tree reads
   * from the outer caller (parent) down to the send call (child).
   */
  const ordered = frames.slice().reverse();
  for (let depth = 0; depth < ordered.length; depth += 1) {
    const frame = ordered[depth];
    if (typeof frame === "string" || !frame.url) {
      list.appendChild(el("div", { className: "stack-empty", textContent: String(frame) }));
      continue;
    }
    const line = Math.max(1, Number(frame.line) || 1);
    const column = Math.max(1, Number(frame.column) || 1);
    const fn = frame.fn || "(anonymous)";
    const location = frame.url + ":" + line + ":" + column;
    const button = el("button", {
      className: "stack-frame",
      type: "button",
      title: "Open " + location + " in the source",
      style: { paddingLeft: 5 + Math.min(depth, 10) * 12 + "px" },
      attrs: { "aria-label": "Open " + fn + " — " + location }
    });
    button.appendChild(el("span", { className: "frame-arrow", textContent: "↗" }));
    if (depth > 0) button.appendChild(el("span", { className: "frame-branch", textContent: "--" }));
    const body = el("span", { className: "frame-body" });
    body.appendChild(el("span", { className: "frame-fn", textContent: fn }));
    button.appendChild(body);
    button.addEventListener("click", () => openFrameSource(frame));
    list.appendChild(button);
  }
  elements.stackView.appendChild(list);
}

function openFrameSource(frame) {
  if (!frame || !frame.url) return;
  const line = Math.max(1, Number(frame.line) || 1);
  const column = Math.max(1, Number(frame.column) || 1);
  if (globalThis.chrome && chrome.devtools && chrome.devtools.panels && chrome.devtools.panels.openResource) {
    chrome.devtools.panels.openResource(frame.url, line - 1, column - 1, () => {});
    return;
  }
  const viewer = new URL("source.html", location.href);
  viewer.searchParams.set("url", frame.url);
  viewer.searchParams.set("line", String(line));
  viewer.searchParams.set("column", String(column));
  if (globalThis.chrome && chrome.windows && chrome.windows.create) {
    chrome.windows.create({ url: viewer.href, type: "popup", width: 1100, height: 800, focused: true }, () => {
      if (chrome.runtime.lastError) chrome.tabs.create({ url: viewer.href });
    });
  } else {
    window.open(viewer.href, "_blank", "noopener");
  }
}

function renderHeader(elements, message, handlers) {
  const has = Boolean(message);
  for (const button of [elements.replayBtn, elements.starBtn]) {
    if (button) button.disabled = !has;
  }
  if (!has) {
    elements.messageDirection.className = "direction-pill";
    elements.messageDirection.textContent = "—";
    elements.messageTitle.textContent = "Select a message";
    elements.messageSubtitle.textContent = "Click a message on the left to inspect it";
    elements.starBtn.textContent = "★";
    elements.starBtn.setAttribute("aria-pressed", "false");
    elements.openFrameBtn.disabled = true;
    return;
  }
  const direction = message.direction === "in" ? "in" : "out";
  elements.messageDirection.className = "direction-pill " + direction;
  elements.messageDirection.textContent = direction === "in" ? "IN" : "OUT";
  elements.messageTitle.textContent = channelLabel(message.channel) + (message.status === "error" ? " · error" : "");
  const fullUrl = messageUrl(message);
  elements.messageSubtitle.textContent = fullUrl || descriptorLabel(message.source) + "  →  " + descriptorLabel(message.target);
  elements.messageSubtitle.title = fullUrl || elements.messageSubtitle.textContent;
  elements.starBtn.textContent = isStarred(message.id) ? "★" : "☆";
  elements.starBtn.setAttribute("aria-pressed", String(isStarred(message.id)));
  const sendable = canSend(message);
  elements.replayBtn.disabled = !sendable;
  elements.replayBtn.title = sendable
    ? "Send the edited payload along the captured route (" + routeDescription(message, state.frames) + ")"
    : "This route is no longer available";
  const frame = frameForKey(message.frameKey);
  elements.openFrameBtn.disabled = !(frame && frame.url);
}

function renderMeta(elements, message) {
  const chips = [];
  chips.push(chip("time", formatClock(message.ts), formatFullTime(message.ts)));
  chips.push(chip("channel", channelLabel(message.channel)));
  chips.push(chip("direction", message.direction === "in" ? "delivered" : "outgoing", "", message.direction === "in" ? "accent" : ""));
  if (message.status) {
    chips.push(chip("status", message.status, "", message.status === "error" ? "error" : ""));
  }
  chips.push(chip("size", formatBytes(message.size)));
  if (message.targetOrigin) chips.push(chip("targetOrigin", targetOriginLabel(message.targetOrigin), "", message.targetOrigin === "*" ? "" : "accent"));
  if (message.origin) chips.push(chip("origin", message.origin));
  if (message.meta && message.meta.crossFrameCall) chips.push(chip("caller", message.meta.callerHref || "cross-frame call", message.meta.callerHref, "accent"));
  if (message.ports && message.ports.length) chips.push(chip("ports", String(message.ports.length), "MessagePort transferables"));
  if (message.transfer && message.transfer.length) chips.push(chip("transfer", String(message.transfer.length), message.transfer.map((item) => item.kind).join(", ")));
  if (message.truncated) chips.push(chip("truncated", "yes", "Data was truncated by the agent", "error"));
  if (message.error) chips.push(chip("error", message.error, message.error, "error"));
  const fragment = document.createDocumentFragment();
  for (const node of chips) fragment.appendChild(node);
  elements.metaStrip.replaceChildren(fragment);
  if (!chips.length) elements.metaStrip.replaceChildren(el("span", { className: "meta-empty", textContent: "No metadata" }));
}

function chip(label, value, title, kind = "") {
  const node = el("span", { className: "meta-chip " + kind, title: title || label + ": " + value });
  node.appendChild(el("span", { textContent: label }));
  node.appendChild(el("b", { textContent: String(value == null ? "" : value) }));
  return node;
}

function renderContext(elements, message, handlers) {
  const frame = frameForKey(message.frameKey);
  const sourceFrame = message.sourceFrameKey ? frameForKey(message.sourceFrameKey) : null;
  const targetFrame = message.targetFrameKey ? frameForKey(message.targetFrameKey) : null;
  const grid = el("div", { className: "context-grid" });

  grid.appendChild(card("Route", [
    row("source", descriptorLabel(message.source)),
    row("target", descriptorLabel(message.target)),
    row("via", message.via || message.channel),
    row("frame", frame ? pathLabel(frame.path) + " · " + frameDisplayName(frame) : (message.frameKey || "unknown"))
  ]));

  grid.appendChild(card("Window / origin", [
    row("source origin", message.source && message.source.origin || "null"),
    row("target origin", message.targetOrigin || "(not set)"),
    row("event origin", message.origin || "(not provided)"),
    row("caller", message.meta && message.meta.callerHref ? message.meta.callerHref : "(direct call)")
  ]));

  const payloadRows = [
    row("kind", message.dataKind || "unknown"),
    row("preview", messagePreview(message) || "(empty)"),
    row("size", formatBytes(message.size)),
    row("truncated", message.truncated ? "yes" : "no")
  ];
  if (message.ports && message.ports.length) payloadRows.push(row("ports", message.ports.map((port) => port.id || "?").join(", ")));
  if (message.transfer && message.transfer.length) payloadRows.push(row("transfer", message.transfer.map((item) => item.kind + (item.byteLength ? " (" + formatBytes(item.byteLength) + ")" : "")).join(", ")));
  grid.appendChild(card("Payload", payloadRows));

  const framesCard = card("Frames", [
    row("self frame", frame ? frameShortUrl(frame) : "(not in registry)"),
    row("source frame", sourceFrame ? pathLabel(sourceFrame.path) + " · " + frameShortUrl(sourceFrame) : descriptorLabel(message.source)),
    row("target frame", targetFrame ? pathLabel(targetFrame.path) + " · " + frameShortUrl(targetFrame) : descriptorLabel(message.target))
  ].concat(message.meta && message.meta.callerHref ? [row("caller frame", message.meta.callerHref)] : []));
  grid.appendChild(framesCard);

  if (message.error || (message.meta && Object.keys(message.meta).length)) {
    const metaCard = card("Raw meta", [row("meta", safeJson(message.meta || {}, 0))]);
    grid.appendChild(metaCard);
  }

  const box = el("div");
  box.appendChild(grid);
  if (message.error) {
    const errorCard = card("Error", [row("message", message.error)]);
    errorCard.classList.add("context-card");
    const body = errorCard.querySelector(".card-body");
    body.replaceChildren(el("pre", { className: "json-box", textContent: message.error }));
    box.appendChild(errorCard);
  }
  elements.contextView.replaceChildren(box);
}

function card(title, rows) {
  const node = el("div", { className: "context-card" });
  node.appendChild(el("h3", { textContent: title }));
  const body = el("div", { className: "card-body" });
  const dl = el("dl", { className: "kv" });
  for (const [key, value] of rows) {
    dl.appendChild(el("dt", { textContent: key }));
    dl.appendChild(el("dd", { textContent: value }));
  }
  body.appendChild(dl);
  node.appendChild(body);
  return node;
}

function row(key, value) { return [key, String(value == null ? "" : value)]; }

function renderDescriptorView(message) {
  const root = el("div");
  const sections = [
    ["Source", message.source],
    ["Target", message.target],
    ["Message", { id: message.id, channel: message.channel, direction: message.direction, status: message.status, dataKind: message.dataKind, size: message.size, truncated: message.truncated, targetOrigin: message.targetOrigin }],
    ["Ports", message.ports],
    ["Transfer", message.transfer],
    ["Meta", message.meta]
  ];
  for (const [title, value] of sections) {
    root.appendChild(el("div", { className: "descriptor-section", textContent: title }));
    const grid = el("div", { className: "descriptor-grid" });
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, item] of Object.entries(value)) {
        grid.appendChild(el("div", { className: "descriptor-key", textContent: key }));
        grid.appendChild(el("div", { className: "descriptor-value", textContent: formatValue(item) }));
      }
    } else {
      grid.appendChild(el("div", { className: "descriptor-key", textContent: "value" }));
      grid.appendChild(el("div", { className: "descriptor-value", textContent: formatValue(value) }));
    }
    root.appendChild(grid);
  }
  return root;
}

function formatValue(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object") return safeJson(value, 0);
  return String(value);
}

function findPair(event) {
  if (!event) return null;
  const candidates = state.messages.filter((item) => item.id !== event.id && item.channel === event.channel);
  const scored = candidates.map((item) => {
    let score = 0;
    let confidence = "route";
    if (item.replyTo === event.id || event.replyTo === item.id) { score += 100; confidence = "reply"; }
    if (item.replayOf === event.id || event.replayOf === item.id) { score += 80; confidence = "replay"; }
    if (item.direction !== event.direction) score += 10;
    if (item.preview && event.preview && item.preview === event.preview) score += 30;
    if (item.size && event.size && Math.abs(item.size - event.size) < 4) score += 5;
    if (item.targetFrameKey && event.targetFrameKey && item.targetFrameKey === event.targetFrameKey) score += 12;
    if (item.sourceFrameKey && event.sourceFrameKey && item.sourceFrameKey === event.sourceFrameKey) score += 6;
    if (item.channel === event.channel) score += 3;
    const distance = Math.abs((item.ts || 0) - (event.ts || 0));
    if (distance < 15000) score += 8;
    if (distance > 60000) score -= 30;
    return { event: item, score, confidence, distance };
  }).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.distance - b.distance);
  return scored[0] || null;
}

function renderPair(elements, message, handlers) {
  const pair = findPair(message);
  const root = el("div");
  if (pair) {
    root.appendChild(el("div", { className: "descriptor-section", textContent: "Matched " + pair.confidence + " · " + formatClock(pair.event.ts) }));
    root.appendChild(pairCard(pair.event, handlers));
  } else {
    root.appendChild(el("div", { className: "pair-empty", textContent: "No matching delivery or response yet. Same-route messages, replies, and replies to this message will appear here." }));
  }
  const chain = state.messages.filter((item) =>
    item.replyTo === message.id || item.replayOf === message.id || message.replyTo === item.id || message.replayOf === item.id
  ).sort((a, b) => a.ts - b.ts);
  if (chain.length) {
    root.appendChild(el("div", { className: "descriptor-section", textContent: "Reply / replay chain" }));
    for (const item of chain) root.appendChild(pairCard(item, handlers));
  }
  elements.pairView.replaceChildren(root);
}

function pairCard(event, handlers) {
  const node = el("div", { className: "context-card", style: { cursor: "pointer", marginBottom: "6px" } });
  const header = el("div", { style: { display: "flex", gap: "6px", alignItems: "center", padding: "6px 8px", borderBottom: "1px solid var(--border)" } });
  header.appendChild(el("span", { className: "dir-badge " + (event.direction === "in" ? "in" : "out"), textContent: event.direction === "in" ? "IN" : "OUT" }));
  header.appendChild(el("span", { className: "channel-chip", textContent: channelLabel(event.channel) }));
  header.appendChild(el("span", { className: "listener-source", textContent: formatClock(event.ts) }));
  if (event.replyTo) header.appendChild(el("span", { className: "frame-tag accent", textContent: "reply" }));
  if (event.replayOf) header.appendChild(el("span", { className: "frame-tag", textContent: "replay" }));
  node.appendChild(header);
  node.appendChild(el("div", { className: "card-body", textContent: messagePreview(event) || "(empty payload)" }));
  node.addEventListener("click", () => {
    selectMessage(event.id);
    handlers.onSelect && handlers.onSelect(event.id);
  });
  return node;
}

function renderTimeline(elements, message, handlers) {
  const related = state.messages.filter((item) => {
    if (item.channel !== message.channel) return false;
    if (item.frameKey === message.frameKey) return true;
    if (item.sourceFrameKey && message.sourceFrameKey && item.sourceFrameKey === message.sourceFrameKey) return true;
    if (item.targetFrameKey && message.targetFrameKey && item.targetFrameKey === message.targetFrameKey) return true;
    return false;
  }).sort((a, b) => a.ts - b.ts);
  const index = related.findIndex((item) => item.id === message.id);
  const start = Math.max(0, index - 18);
  const slice = related.slice(start, start + 40);
  const root = el("div");
  if (!slice.length) {
    root.appendChild(el("div", { className: "pair-empty", textContent: "No nearby messages on this route." }));
  }
  for (const item of slice) {
    const node = el("div", { className: "timeline-row", style: item.id === message.id ? { background: "var(--accent-soft)" } : {} });
    node.appendChild(el("span", { className: "timeline-time", textContent: formatClock(item.ts) }));
    const body = el("div", { className: "timeline-body" });
    body.appendChild(el("div", { className: "timeline-title", textContent: (item.direction === "in" ? "IN" : "OUT") + " · " + channelLabel(item.channel) + " · " + (messagePreview(item).slice(0, 100) || "(empty)") }));
    body.appendChild(el("div", { className: "timeline-sub", textContent: descriptorLabel(item.source) + " → " + descriptorLabel(item.target) }));
    node.appendChild(body);
    node.addEventListener("click", () => {
      selectMessage(item.id);
      handlers.onSelect && handlers.onSelect(item.id);
    });
    root.appendChild(node);
  }
  elements.timelineView.replaceChildren(root);
}

export function setEditorTab(tab) {
  currentTab = tab || "payload";
  for (const button of document.querySelectorAll("#editor-tabs .tab")) {
    button.classList.toggle("active", button.dataset.editorTab === currentTab);
  }
  const editor = $("#payload-editor");
  const raw = $("#raw-view");
  const descriptor = $("#descriptor-view");
  if (!editor) return;
  editor.classList.toggle("hidden", currentTab !== "payload");
  raw.classList.toggle("hidden", currentTab !== "raw");
  descriptor.classList.toggle("hidden", currentTab !== "descriptor");
}

export function setContextTab(tab) {
  for (const button of document.querySelectorAll("#context-tabs .tab")) {
    button.classList.toggle("active", button.dataset.contextTab === tab);
  }
  const map = { context: "context-view", pair: "pair-view", timeline: "timeline-view" };
  for (const [key, id] of Object.entries(map)) {
    const node = document.getElementById(id);
    if (node) node.classList.toggle("hidden", key !== tab);
  }
}

export function setEditorError(elements, text) {
  elements.editorStatus.textContent = text;
  elements.editorStatus.classList.add("error");
}

export function setEditorOk(elements, text) {
  elements.editorStatus.textContent = text;
  elements.editorStatus.classList.remove("error");
}

export function markClean() { dirty = false; }