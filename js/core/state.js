import { bus, EVENTS } from "./events.js";
import { frameKey } from "./utils/frames.js";

const MAX_MESSAGES = 3000;
const MAX_BYTES = 64 * 1024 * 1024;

export const state = {
  messages: [],
  byId: new Map(),
  nextSeq: 1,
  totalBytes: 0,
  frames: [],
  tabs: [],
  activeTabId: null,
  inspectedTabId: null,
  selectedId: null,
  activeFrameKey: null,
  filters: { query: "", regex: false, channel: "", direction: "", starred: false },
  sidebarTab: "messages",
  sortOrder: loadSortOrder(),
  editorTab: "payload",
  contextTab: "context",
  paused: false,
  connected: false,
  demo: false,
  simpleMode: true,
  statusText: "Connecting…",
  starred: loadStarred(),
  listenersByFrame: new Map(),
  listeners: [],
  pendingCommands: new Map(),
  commandSeq: 0,
  matchIndex: -1,
  matches: []
};

function loadSortOrder() {
  try { return localStorage.getItem("cm:sort-order") === "asc" ? "asc" : "desc"; }
  catch (error) { return "desc"; }
}

function loadStarred() {
  try {
    const raw = localStorage.getItem("cm:starred");
    return new Set(raw ? JSON.parse(raw) : []);
  } catch (error) { return new Set(); }
}

function persistStarred() {
  try { localStorage.setItem("cm:starred", JSON.stringify(Array.from(state.starred))); } catch (error) { /* ignore */ }
}

export function eventBytes(event) {
  return Math.max(800, Number(event && event.size || 0) + 1800);
}

export function addMessage(event) {
  if (!event || !event.id) return null;
  const existing = state.byId.get(event.id);
  if (existing) {
    Object.assign(existing, event);
    bus.emit(EVENTS.MESSAGES, { changed: existing });
    return existing;
  }
  state.messages.push(event);
  state.byId.set(event.id, event);
  if (!Number.isInteger(event.seq) || event.seq < 1) event.seq = state.nextSeq++;
  else state.nextSeq = Math.max(state.nextSeq, event.seq + 1);
  state.totalBytes += eventBytes(event);
  trimMessages();
  if (!state.selectedId || !state.byId.has(state.selectedId)) {
    state.selectedId = event.id;
    state.matchIndex = state.messages.length - 1;
    bus.emit(EVENTS.SELECTION, event);
  }
  bus.emit(EVENTS.MESSAGES, { added: event });
  return event;
}

function trimMessages() {
  let removedSelected = false;
  while ((state.messages.length > MAX_MESSAGES || state.totalBytes > MAX_BYTES) && state.messages.length > 1) {
    const removed = state.messages.shift();
    state.byId.delete(removed.id);
    state.totalBytes -= eventBytes(removed);
    if (removed.id === state.selectedId) removedSelected = true;
  }
  if (removedSelected) {
    /*
     * The selected row just fell off the buffer. Keep a valid selection by
     * moving to the oldest surviving row (the neighbour of the evicted one)
     * instead of leaving the details pane pointing at a missing id.
     */
    const next = state.messages[0] || null;
    state.selectedId = next ? next.id : null;
    state.matchIndex = next ? 0 : -1;
    bus.emit(EVENTS.SELECTION, next);
  }
  if (state.totalBytes < 0) state.totalBytes = 0;
}

export function replaceMessages(list) {
  const previousSelectedId = state.selectedId;
  state.messages = [];
  state.byId.clear();
  state.totalBytes = 0;
  for (const event of list || []) {
    if (!event || !event.id || state.byId.has(event.id)) continue;
    /*
     * The snapshot already arrives in capture order. Do not sort by event.ts:
     * clocks differ between frames, so that can reorder rows (and therefore
     * the visible 1, 2, 3 sequence) after a reconnect.
     */
    event.seq = state.messages.length + 1;
    state.messages.push(event);
    state.byId.set(event.id, event);
    state.totalBytes += eventBytes(event);
  }
  trimMessages();
  /*
   * A restored snapshot can be larger than the panel buffer. Re-number the
   * survivors after trimming so the visible # column still starts at 1 and
   * has no gap; doing this after trimming avoids nextSeq jumping past the
   * last visible sequence.
   */
  for (let index = 0; index < state.messages.length; index += 1) {
    state.messages[index].seq = index + 1;
  }
  state.nextSeq = state.messages.length + 1;
  let selected = state.selectedId ? state.byId.get(state.selectedId) : null;
  if (!selected && state.messages.length) {
    selected = state.messages[state.messages.length - 1];
    state.selectedId = selected.id;
    bus.emit(EVENTS.SELECTION, selected);
  } else if (!selected && previousSelectedId) {
    state.selectedId = null;
    bus.emit(EVENTS.SELECTION, null);
  }
  state.matchIndex = selected ? state.messages.indexOf(selected) : -1;
  bus.emit(EVENTS.MESSAGES, { replaced: true });
}

export function removeMessage(id) {
  const event = state.byId.get(id);
  if (!event) return;
  state.byId.delete(id);
  state.messages = state.messages.filter((item) => item.id !== id);
  state.totalBytes -= eventBytes(event);
  if (state.selectedId === id) {
    const next = state.messages[state.messages.length - 1] || null;
    state.selectedId = next ? next.id : null;
    bus.emit(EVENTS.SELECTION, next);
  }
  bus.emit(EVENTS.MESSAGES, { removed: event });
}

export function clearMessages() {
  state.messages = [];
  state.byId.clear();
  state.nextSeq = 1;
  state.totalBytes = 0;
  state.selectedId = null;
  state.matches = [];
  state.matchIndex = -1;
  bus.emit(EVENTS.MESSAGES, { cleared: true });
  bus.emit(EVENTS.SELECTION, null);
}

export function selectMessage(id, options = {}) {
  if (id && !state.byId.has(id)) return;
  if (state.selectedId === id && !options.force) return;
  state.selectedId = id;
  const event = id ? state.byId.get(id) : null;
  state.matchIndex = event ? state.messages.indexOf(event) : -1;
  bus.emit(EVENTS.SELECTION, event);
}

export function selectedMessage() {
  return state.selectedId ? state.byId.get(state.selectedId) || null : null;
}

export function setFrames(frames) {
  state.frames = Array.isArray(frames) ? frames : [];
  state.listenersByFrame.clear();
  for (const frame of state.frames) {
    if (!Array.isArray(frame.listeners)) continue;
    const key = frame.key || frameKey(frame.tabId, frame.frameId);
    state.listenersByFrame.set(key, frame.listeners.map((listener) => ({ ...listener, frameKey: key })));
  }
  rebuildListeners();
  bus.emit(EVENTS.FRAMES);
}

function rebuildListeners() {
  state.listeners = [];
  for (const list of state.listenersByFrame.values()) state.listeners.push(...list);
}

export function upsertFrame(frame) {
  if (!frame) return;
  const key = frame.key || frameKey(frame.tabId, frame.frameId);
  const index = state.frames.findIndex((item) => (item.key || frameKey(item.tabId, item.frameId)) === key);
  if (index >= 0) state.frames[index] = { ...state.frames[index], ...frame };
  else state.frames.push(frame);
  bus.emit(EVENTS.FRAMES);
}

export function setTabs(tabs) {
  state.tabs = Array.isArray(tabs) ? tabs : [];
  bus.emit(EVENTS.TABS);
}

export function setListeners(frameKeyValue, listeners) {
  if (frameKeyValue) {
    const normalized = Array.isArray(listeners) ? listeners.map((listener) => ({ ...listener, frameKey: frameKeyValue })) : [];
    state.listenersByFrame.set(frameKeyValue, normalized);
  }
  rebuildListeners();
  bus.emit(EVENTS.LISTENERS);
}

export function setFilter(patch) {
  Object.assign(state.filters, patch);
  bus.emit(EVENTS.FILTERS);
}

export function toggleSortOrder() {
  state.sortOrder = state.sortOrder === "asc" ? "desc" : "asc";
  try { localStorage.setItem("cm:sort-order", state.sortOrder); } catch (error) { /* ignore */ }
  bus.emit(EVENTS.MESSAGES, { sorted: state.sortOrder });
  return state.sortOrder;
}

export function toggleStar(id) {
  if (state.starred.has(id)) state.starred.delete(id);
  else state.starred.add(id);
  persistStarred();
  bus.emit(EVENTS.MESSAGES, { starred: id });
}

export function isStarred(id) {
  return state.starred.has(id);
}

export function setConnection(connected, statusText) {
  state.connected = Boolean(connected);
  if (statusText) state.statusText = statusText;
  bus.emit(EVENTS.CONNECTION);
}

export function setPaused(paused) {
  state.paused = Boolean(paused);
  bus.emit(EVENTS.PAUSED);
}

export function setActiveFrame(key) {
  state.activeFrameKey = key || null;
  bus.emit(EVENTS.FILTERS);
}

export function visibleMessages() {
  const filters = state.filters;
  let pattern = null;
  if (filters.query) {
    if (filters.regex) {
      try { pattern = new RegExp(filters.query, "i"); } catch (error) { pattern = null; }
    }
  }
  const query = filters.query.toLowerCase();
  const output = [];
  const ascending = state.sortOrder === "asc";
  const start = ascending ? 0 : state.messages.length - 1;
  const end = ascending ? state.messages.length : -1;
  const step = ascending ? 1 : -1;
  for (let i = start; i !== end; i += step) {
    const event = state.messages[i];
    if (filters.channel && event.channel !== filters.channel) continue;
    if (filters.direction && event.direction !== filters.direction) continue;
    if (filters.starred && !state.starred.has(event.id)) continue;
    if (state.activeFrameKey) {
      if (event.frameKey !== state.activeFrameKey && event.sourceFrameKey !== state.activeFrameKey && event.targetFrameKey !== state.activeFrameKey) continue;
    }
    if (filters.query) {
      const haystack = [
        event.seq, "#" + event.seq, event.preview, event.rawText, event.dataKind, event.channel, event.origin,
        event.tabUrl, event.error, JSON.stringify(event.source || {}), JSON.stringify(event.target || {}), JSON.stringify(event.meta || {})
      ].join(" ").toLowerCase();
      if (pattern ? !pattern.test(haystack) : !haystack.includes(query)) continue;
    }
    output.push(event);
  }
  return output;
}

export function frameForKey(key) {
  return state.frames.find((frame) => (frame.key || frameKey(frame.tabId, frame.frameId)) === key) || null;
}

export function activeTabFrame() {
  return state.frames.find((frame) => frame.tabId === state.activeTabId && frame.frameId === 0) || null;
}
