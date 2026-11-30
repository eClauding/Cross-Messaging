import { state, visibleMessages, isStarred } from "../core/state.js";
import { el, clear } from "../core/utils/dom.js";
import { channelLabel, formatClock, messageUrl } from "../core/utils/message-data.js";
import { buildFrameTree, flattenFrames, frameDisplayName, frameShortUrl, pathLabel } from "../core/utils/frames.js";

export function renderSidebar(elements, handlers = {}) {
  renderSummary(elements);
  renderMessages(elements, handlers);
  renderFrames(elements, handlers);
  renderListeners(elements, handlers);
}

function renderSummary(elements) {
  const frameCount = state.frames.filter((frame) => frame.tabId === state.activeTabId).length;
  if (elements.summary) elements.summary.textContent = state.messages.length + (state.messages.length === 1 ? " message" : " messages") + (state.simpleMode ? "" : " · " + frameCount + " frames");
  if (elements.pausedHint) elements.pausedHint.classList.toggle("hidden", !state.paused);
  if (elements.pauseBtn) {
    elements.pauseBtn.setAttribute("aria-pressed", String(state.paused));
    elements.pauseLabel.textContent = state.paused ? "Resume" : "Pause";
    elements.pauseGlyph.textContent = state.paused ? "▶" : "Ⅱ";
  }
}

function renderSortHeader(elements) {
  const ascending = state.sortOrder === "asc";
  if (elements.sortArrow) elements.sortArrow.textContent = ascending ? "↑" : "↓";
  if (elements.sortId) {
    elements.sortId.title = ascending ? "Oldest first — click for newest first" : "Newest first — click for oldest first";
    elements.sortId.setAttribute("aria-label", "Message order: " + (ascending ? "oldest first" : "newest first") + ". Click to show " + (ascending ? "newest first" : "oldest first") + ".");
  }
}

function renderMessages(elements, handlers) {
  const list = elements.messageList;
  if (!list) return;
  renderSortHeader(elements);
  const visible = visibleMessages();
  const fragment = document.createDocumentFragment();
  if (!visible.length) {
    const empty = el("div", { className: "empty-state" });
    empty.appendChild(el("div", { className: "empty-glyph", textContent: state.messages.length ? "∅" : "⇄" }));
    empty.appendChild(el("div", { textContent: state.messages.length ? "No matching messages" : "No messages yet" }));
    empty.appendChild(el("p", { textContent: state.messages.length ? "Try a different search or filter." : "Messages sent between frames, workers, and windows will appear here." }));
    fragment.appendChild(empty);
  } else {
    const limit = 500;
    for (const event of visible.slice(0, limit)) {
      fragment.appendChild(renderMessageItem(event, handlers));
    }
    if (visible.length > limit) {
      fragment.appendChild(el("div", { className: "empty-state", textContent: "Showing " + limit + " of " + visible.length + " matches." }));
    }
  }
  clear(list);
  list.appendChild(fragment);
  if (state.selectedId) {
    const selected = list.querySelector('[data-message-id="' + cssEscape(state.selectedId) + '"]');
    if (selected && handlers.scrollSelection !== false) selected.scrollIntoView({ block: "nearest" });
  }
}

function renderMessageItem(event, handlers) {
  const selected = event.id === state.selectedId;
  const url = messageUrl(event);
  const item = el("div", {
    className: "message-item" + (selected ? " selected" : "") + (event.status === "error" ? " error" : ""),
    dataset: { messageId: event.id },
    role: "listitem",
    tabIndex: 0,
    title: url || "Unknown URL"
  });
  item.addEventListener("click", () => handlers.onSelect && handlers.onSelect(event.id));
  item.addEventListener("keydown", (keyEvent) => {
    if (keyEvent.key === "Enter" || keyEvent.key === " ") {
      keyEvent.preventDefault();
      handlers.onSelect && handlers.onSelect(event.id);
    }
  });

  const sequence = Number.isInteger(event.seq) && event.seq > 0 ? event.seq : "—";
  const idCell = el("div", { className: "message-id-cell" });
  idCell.appendChild(el("span", {
    className: "message-id",
    textContent: String(sequence),
    title: "Message #" + sequence
  }));

  const directionCell = el("div", { className: "message-direction-cell" });
  directionCell.appendChild(el("span", {
    className: "message-direction " + (event.direction === "in" ? "in" : "out"),
    textContent: event.direction === "in" ? "IN" : "OUT",
    title: event.direction === "in" ? "Delivered" : "Outgoing"
  }));

  const meta = [
    event.direction === "in" ? "IN" : "OUT",
    channelLabel(event.channel),
    formatClock(event.ts),
    isStarred(event.id) ? "starred" : "",
    event.error ? "Error: " + event.error : ""
  ].filter(Boolean).join(" · ");
  item.title = "Message #" + sequence + " · " + meta + "\n" + (url || "Unknown URL");
  item.setAttribute("aria-label", "Message #" + sequence + ", " + (event.direction === "in" ? "delivered" : "outgoing") + ": " + (url || "Unknown URL"));
  item.appendChild(idCell);
  item.appendChild(directionCell);
  item.appendChild(el("div", { className: "message-url", textContent: url || "Unknown URL" }));
  return item;
}

function renderFrames(elements, handlers) {
  const pane = elements.frameTree;
  if (!pane) return;
  const frames = state.frames.filter((frame) => frame.tabId === state.activeTabId);
  const tree = buildFrameTree(frames, state.activeTabId);
  const flat = flattenFrames(tree);
  if (elements.frameSummary) {
    const connected = frames.filter((frame) => frame.connected).length;
    elements.frameSummary.textContent = frames.length ? frames.length + " frames · " + connected + " connected" : "No frames yet";
  }
  clear(pane);
  if (!flat.length) {
    pane.appendChild(el("div", { className: "empty-state", textContent: "Waiting for a frame to report in. Open or reload the inspected page." }));
    return;
  }
  for (const entry of flat) {
    const frame = entry.frame;
    const key = frame.key || String(frame.tabId) + ":" + frame.frameId;
    const node = el("div", {
      className: "frame-node" + (state.activeFrameKey === key ? " selected" : ""),
      dataset: { frameKey: key },
      style: { "--depth": String(entry.depth) },
      title: frameShortUrl(frame)
    });
    node.appendChild(el("span", { className: "frame-dot" + (frame.connected ? " connected" : "") }));
    const main = el("div", { className: "frame-main" });
    main.appendChild(el("div", { className: "frame-title", textContent: frameDisplayName(frame) }));
    main.appendChild(el("div", { className: "frame-url", textContent: frameShortUrl(frame) }));
    const tags = el("div", { className: "frame-tags" });
    tags.appendChild(el("span", { className: "frame-tag accent", textContent: pathLabel(frame.path) }));
    if (frame.frameId === 0) tags.appendChild(el("span", { className: "frame-tag", textContent: "top" }));
    if (frame.connected) tags.appendChild(el("span", { className: "frame-tag", textContent: "agent" }));
    if (frame.listeners && frame.listeners.length) tags.appendChild(el("span", { className: "frame-tag", textContent: frame.listeners.length + " listeners" }));
    main.appendChild(tags);
    node.appendChild(main);
    node.addEventListener("click", () => {
      if (state.activeFrameKey === key) handlers.onFrameFilter && handlers.onFrameFilter(null);
      else handlers.onFrameFilter && handlers.onFrameFilter(key);
    });
    pane.appendChild(node);
  }
}

function renderListeners(elements, handlers) {
  const pane = elements.listenerList;
  if (!pane) return;
  const filter = elements.listenerFrameFilter ? elements.listenerFrameFilter.value : "";
  const listeners = state.listeners.filter((listener) => {
    if (!filter) return true;
    return (listener.frameKey || "") === filter;
  });
  if (elements.listenerFrameFilter) {
    const current = elements.listenerFrameFilter.value;
    clear(elements.listenerFrameFilter);
    elements.listenerFrameFilter.appendChild(el("option", { value: "", textContent: "All frames" }));
    for (const frame of state.frames.filter((item) => item.tabId === state.activeTabId)) {
      const key = frame.key || String(frame.tabId) + ":" + frame.frameId;
      elements.listenerFrameFilter.appendChild(el("option", { value: key, textContent: pathLabel(frame.path) + " · " + frameDisplayName(frame) }));
    }
    elements.listenerFrameFilter.value = current;
  }
  clear(pane);
  if (!listeners.length) {
    pane.appendChild(el("div", { className: "empty-state", textContent: state.listeners.length ? "No listeners for this frame" : "No message listeners registered yet." }));
    return;
  }
  for (const listener of listeners.slice(0, 400)) {
    const item = el("div", { className: "listener-item" });
    const top = el("div", { className: "listener-top" });
    top.appendChild(el("span", { className: "listener-type", textContent: listener.type || "message" }));
    top.appendChild(el("span", { className: "listener-target", textContent: listener.targetLabel || listener.targetType || "target" }));
    if (listener.name) top.appendChild(el("span", { className: "frame-tag", textContent: listener.name }));
    item.appendChild(top);
    item.appendChild(el("div", { className: "listener-source", textContent: (listener.source || "anonymous").split("\n")[0] }));
    pane.appendChild(item);
  }
}

function cssEscape(value) {
  if (globalThis.CSS && CSS.escape) return CSS.escape(String(value));
  return String(value).replace(/["\\]/g, "\\$&");
}