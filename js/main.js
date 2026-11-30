import { $, $$, debounce, copyText, isTypingTarget } from "./core/utils/dom.js";
import { state, addMessage, replaceMessages, clearMessages, selectMessage, selectedMessage, setFrames, upsertFrame, setTabs, setListeners, setFilter, toggleStar, setPaused, setActiveFrame, visibleMessages, toggleSortOrder } from "./core/state.js";
import { initTheme } from "./ui/theme.js";
import { toast } from "./ui/toast.js";
import { renderSidebar } from "./ui/sidebar.js";
import { initDetails, renderDetails, setEditorError, setEditorOk, markClean, setEditorTab, setContextTab } from "./ui/details.js";
import { confirmDialog } from "./ui/modals.js";
import { Connection, isDemoMode } from "./messaging/connection.js";
import { buildSendCommand, canSend } from "./messaging/commands.js";
import { frameKey } from "./core/utils/frames.js";

const elements = {
  status: $("#status"),
  statusDot: $("#status-dot"),
  statusText: $("#status-text"),
  demoBadge: $("#demo-badge"),
  summary: $("#summary"),
  sortId: $("#sort-id"),
  sortArrow: $("#sort-arrow"),
  pausedHint: $("#paused-hint"),
  pauseBtn: $("#pause-btn"),
  pauseLabel: $("#pause-label"),
  pauseGlyph: $("#pause-glyph"),
  messageList: $("#message-list"),
  frameTree: $("#frame-tree"),
  frameSummary: $("#frame-summary"),
  framePane: $("#frame-pane"),
  listenerPane: $("#listener-pane"),
  listenerList: $("#listener-list"),
  listenerFrameFilter: $("#listener-frame-filter"),
  searchInput: $("#search-input"),
  regexToggle: $("#regex-toggle"),
  channelFilter: $("#channel-filter"),
  directionFilter: $("#direction-filter"),
  starredFilter: $("#starred-filter"),
  resetFilters: $("#reset-filters"),
  filtersToggle: $("#filters-toggle"),
  extraFilters: $("#extra-filters"),
  messageDirection: $("#message-direction"),
  messageTitle: $("#message-title"),
  messageSubtitle: $("#message-subtitle"),
  metaStrip: $("#meta-strip"),
  payloadEditor: $("#payload-editor"),
  stackView: $("#stack-view"),
  stackHint: $("#stack-hint"),
  rawView: $("#raw-view"),
  descriptorView: $("#descriptor-view"),
  editorStatus: $("#editor-status"),
  editorSize: $("#editor-size"),
  payloadMode: $("#payload-mode"),
  replayBtn: $("#replay-btn"),
  starBtn: $("#star-btn"),
  contextView: $("#context-view"),
  pairView: $("#pair-view"),
  timelineView: $("#timeline-view"),
  openFrameBtn: $("#open-frame-btn"),
  copyContextBtn: $("#copy-context-btn"),
  formatBtn: $("#format-btn"),
  copyEditorBtn: $("#copy-editor-btn"),
  clearBtn: $("#clear-btn"),
  sidebar: $("#sidebar"),
  sidebarResize: $("#sidebar-resize"),
  mainResize: $("#main-resize"),
  mainContent: $("#main-content"),
  container: $("#container"),
  toastContainer: $("#toast-container"),
  modalRoot: $("#modal-root"),
  refreshFramesBtn: $("#refresh-frames-btn")
};

let connection = null;
let pendingRender = false;

const sidebarHandlers = {
  onSelect: (id) => {
    selectMessage(id);
    renderAll(true);
  },
  onFrameFilter: (key) => {
    setActiveFrame(key);
    renderSidebar(elements, sidebarHandlers);
  },
  onToggleSort: () => {
    toggleSortOrder();
    renderSidebar(elements, sidebarHandlers);
  }
};

const detailHandlers = {
  onSelect: (id) => {
    selectMessage(id);
    renderAll(true);
  },
  onCopy: async (text) => {
    await copyText(text);
    toast(elements.toastContainer, "Copied to clipboard", "ok", 1800);
  },
  onOpenUrl: (url) => {
    connection.openUrl(url);
  }
};

function setStatus(text, connected) {
  state.statusText = text;
  if (elements.statusText) elements.statusText.textContent = text;
  if (elements.status) {
    elements.status.classList.toggle("connected", Boolean(connected));
    elements.status.classList.toggle("disconnected", !connected && text !== "Connecting…" && text !== "Reconnecting…");
  }
  if (elements.demoBadge) elements.demoBadge.classList.toggle("hidden", !state.demo);
}

function renderAll(force = false) {
  renderSidebar(elements, sidebarHandlers);
  renderDetails(elements, detailHandlers, { force });
}

function scheduleRender() {
  if (pendingRender) return;
  pendingRender = true;
  requestAnimationFrame(() => {
    pendingRender = false;
    renderAll(false);
  });
}

function applySnapshot(message) {
  state.demo = connection.demo;
  state.inspectedTabId = typeof message.inspectedTabId === "number" ? message.inspectedTabId : (typeof connection.tabId === "number" ? connection.tabId : state.inspectedTabId);
  state.activeTabId = typeof message.inspectedTabId === "number" ? message.inspectedTabId
    : (typeof state.activeTabId === "number" ? state.activeTabId
    : (message.tabs && message.tabs[0] && typeof message.tabs[0].id === "number" ? message.tabs[0].id : 1));
  state.activeFrameKey = null;
  state.listenersByFrame.clear();
  state.listeners = [];
  setTabs(message.tabs || []);
  setFrames(message.frames || []);
  replaceMessages((message.events || []).filter((event) => event && event.id));
  setPaused(message.paused === true);
  if (!state.selectedId && state.messages.length) {
    const newest = state.messages[state.messages.length - 1];
    selectMessage(newest.id);
  }
  renderAll(true);
  if (elements.demoBadge) elements.demoBadge.classList.toggle("hidden", !state.demo);
}

function initConnection() {
  state.demo = isDemoMode;
  connection = new Connection({
    onStatus: (text, connected) => {
      state.demo = connection.demo;
      setStatus(text, connected);
    },
    onSnapshot: applySnapshot,
    onEvent: (event) => {
      if (!event) return;
      addMessage(event);
      scheduleRender();
    },
    onFrame: (frame) => {
      upsertFrame(frame);
      scheduleRender();
    },
    onFrames: (frames) => {
      setFrames(frames);
      scheduleRender();
    },
    onListeners: (key, listeners) => {
      setListeners(key, listeners);
      scheduleRender();
    },
    onCleared: () => {
      clearMessages();
      renderAll(true);
      toast(elements.toastContainer, "Capture cleared", "ok", 1800);
    },
    onPaused: (paused) => {
      setPaused(paused);
      renderAll(false);
    },
    onTabs: (tabs) => {
      setTabs(tabs);
      if (!state.activeTabId && tabs && tabs.length) state.activeTabId = tabs[0].id;
      scheduleRender();
    },
    onTab: (tab) => {
      if (!tab) return;
      const next = state.tabs.filter((item) => item.id !== tab.id);
      next.push(tab);
      setTabs(next);
      scheduleRender();
    },
    onToast: (text, kind) => toast(elements.toastContainer, text, kind),
    onCommandResult: (result) => {
      if (!result) return;
      if (result.ok === false) {
        setEditorError(elements, result.error || "Command failed");
        toast(elements.toastContainer, result.error || "Command failed", "error");
      }
    },
    onCommandError: (requestId, error) => {
      setEditorError(elements, error || "Command failed");
      toast(elements.toastContainer, error || "Command failed", "error");
    },
    onPopup: (popup) => {
      toast(elements.toastContainer, "Popup connected" + (popup && popup.url ? ": " + popup.url : ""), "ok");
    },
    onCommandStart: () => {
      elements.editorStatus.textContent = "Sending…";
      elements.editorStatus.classList.remove("error");
    }
  });
  connection.start();
  connection.getInspectedTab().then((tab) => {
    if (!tab) return;
    state.activeTabId = tab.id;
    if (!state.tabs.some((item) => item.id === tab.id)) setTabs([...state.tabs, tab]);
    if (tab.title) setStatus((connection.demo ? "Demo · " : "Connected · ") + tab.title, true);
  }).catch(() => { /* ignore */ });
}

function initSidebarTabs() {
  for (const button of $$(".sidebar-tab")) {
    button.addEventListener("click", () => {
      const tab = button.dataset.sidebarTab;
      state.sidebarTab = tab;
      for (const candidate of $$(".sidebar-tab")) candidate.classList.toggle("active", candidate === button);
      elements.messageList.classList.toggle("hidden", tab !== "messages");
      elements.framePane.classList.toggle("hidden", tab !== "frames");
      elements.listenerPane.classList.toggle("hidden", tab !== "listeners");
      if (tab === "frames") connection.requestFrames();
    });
  }
}

function initFilters() {
  if (elements.sortId) elements.sortId.addEventListener("click", () => sidebarHandlers.onToggleSort());
  const updateFiltersToggle = () => {
    if (!elements.filtersToggle) return;
    const active = !!(state.filters.direction || state.filters.starred || state.filters.regex);
    elements.filtersToggle.classList.toggle("has-active", active);
  };
  const render = debounce(() => {
    updateFiltersToggle();
    renderSidebar(elements, sidebarHandlers);
  }, 90);
  if (elements.searchInput) {
    elements.searchInput.addEventListener("input", () => {
      setFilter({ query: elements.searchInput.value.trim() });
      render();
    });
  }
  if (elements.regexToggle) {
    elements.regexToggle.addEventListener("click", () => {
      const next = elements.regexToggle.getAttribute("aria-pressed") !== "true";
      elements.regexToggle.setAttribute("aria-pressed", String(next));
      setFilter({ regex: next });
      render();
    });
  }
  if (elements.channelFilter) {
    elements.channelFilter.addEventListener("change", () => {
      setFilter({ channel: elements.channelFilter.value });
      render();
    });
  }
  if (elements.directionFilter) {
    elements.directionFilter.addEventListener("change", () => {
      setFilter({ direction: elements.directionFilter.value });
      render();
    });
  }
  if (elements.starredFilter) {
    elements.starredFilter.addEventListener("click", () => {
      const next = elements.starredFilter.getAttribute("aria-pressed") !== "true";
      elements.starredFilter.setAttribute("aria-pressed", String(next));
      setFilter({ starred: next });
      render();
    });
  }
  if (elements.resetFilters && elements.searchInput) {
    elements.resetFilters.addEventListener("click", () => {
      elements.searchInput.value = "";
      if (elements.channelFilter) elements.channelFilter.value = "";
      if (elements.directionFilter) elements.directionFilter.value = "";
      if (elements.starredFilter) elements.starredFilter.setAttribute("aria-pressed", "false");
      if (elements.regexToggle) elements.regexToggle.setAttribute("aria-pressed", "false");
      setFilter({ query: "", regex: false, channel: "", direction: "", starred: false });
      setActiveFrame(null);
      render();
    });
  }
  if (elements.listenerFrameFilter) elements.listenerFrameFilter.addEventListener("change", () => renderSidebar(elements, sidebarHandlers));
  if (elements.filtersToggle && elements.extraFilters) {
    elements.filtersToggle.addEventListener("click", () => {
      const hidden = elements.extraFilters.classList.toggle("hidden");
      elements.filtersToggle.textContent = hidden ? "More filters" : "Fewer filters";
      elements.filtersToggle.setAttribute("aria-expanded", String(!hidden));
    });
  }
}

function initActions() {
  elements.pauseBtn.addEventListener("click", () => {
    const next = !state.paused;
    setPaused(next);
    connection.pause(next);
    renderSidebar(elements, sidebarHandlers);
    toast(elements.toastContainer, next ? "Capture paused" : "Capture resumed", "ok", 1600);
  });

  elements.clearBtn.addEventListener("click", async () => {
    const ok = await confirmDialog(elements.modalRoot, {
      title: "Clear capture?",
      message: "Remove every captured message from the panel and the extension buffer?",
      detail: "Frames stay connected; new traffic will appear immediately. This cannot be undone.",
      confirmText: "Clear"
    });
    if (!ok) return;
    connection.clear();
    clearMessages();
    renderAll(true);
  });

  if (elements.refreshFramesBtn) {
    elements.refreshFramesBtn.addEventListener("click", () => {
      connection.requestFrames();
      toast(elements.toastContainer, "Frame tree refresh requested", "", 1500);
    });
  }

  elements.replayBtn.addEventListener("click", () => sendSelected());

  elements.starBtn.addEventListener("click", () => {
    const message = selectedMessage();
    if (!message) return;
    toggleStar(message.id);
    renderAll(false);
  });

}

async function sendSelected() {
  const message = selectedMessage();
  if (!message) return;
  const payloadText = elements.payloadEditor.value;
  const payloadMode = elements.payloadMode.value;
  try {
    const command = buildSendCommand(message, payloadText, payloadMode, "send", state.frames);
    if (!canSend(message)) throw new Error("The captured route is no longer available");
    elements.editorStatus.textContent = "Sending…";
    elements.editorStatus.classList.remove("error");
    await connection.command(command);
    /*
     * The user may select another message or keep editing the payload while
     * the command is in flight. Only update the editor that still owns this
     * send; otherwise a late response would mark unrelated or newer edits as
     * clean and claim they were sent.
     */
    const current = selectedMessage();
    if (current && current.id === message.id
      && elements.payloadEditor.value === payloadText
      && elements.payloadMode.value === payloadMode) {
      markClean();
      setEditorOk(elements, "Message sent");
    }
    toast(elements.toastContainer, "Message sent", "ok", 2000);
  } catch (error) {
    setEditorError(elements, error.message || String(error));
    toast(elements.toastContainer, error.message || String(error), "error", 5000);
  }
}

function initResize() {
  const savedSidebar = Number(localStorage.getItem("cm:sidebarWidth"));
  if (savedSidebar >= 250 && savedSidebar <= 620) document.documentElement.style.setProperty("--sidebar-width", savedSidebar + "px");
  const savedContext = Number(localStorage.getItem("cm:contextHeight"));
  if (savedContext >= 150) document.documentElement.style.setProperty("--context-height", savedContext + "px");

  let sidebarDrag = false;
  elements.sidebarResize.addEventListener("pointerdown", (event) => {
    sidebarDrag = true;
    elements.sidebarResize.classList.add("dragging");
    elements.sidebarResize.setPointerCapture && elements.sidebarResize.setPointerCapture(event.pointerId);
    document.body.style.cursor = "col-resize";
    event.preventDefault();
  });
  window.addEventListener("pointermove", (event) => {
    if (!sidebarDrag) return;
    const rect = elements.container.getBoundingClientRect();
    const width = Math.max(250, Math.min(620, event.clientX - rect.left));
    document.documentElement.style.setProperty("--sidebar-width", width + "px");
  });
  window.addEventListener("pointerup", () => {
    if (!sidebarDrag) return;
    sidebarDrag = false;
    elements.sidebarResize.classList.remove("dragging");
    document.body.style.cursor = "";
    const width = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width"));
    if (Number.isFinite(width)) localStorage.setItem("cm:sidebarWidth", String(Math.round(width)));
  });

  if (!elements.mainResize || !elements.mainContent) return;

  let contextDrag = false;
  elements.mainResize.addEventListener("pointerdown", (event) => {
    contextDrag = true;
    elements.mainResize.classList.add("dragging");
    elements.mainResize.setPointerCapture && elements.mainResize.setPointerCapture(event.pointerId);
    document.body.style.cursor = "row-resize";
    event.preventDefault();
  });
  window.addEventListener("pointermove", (event) => {
    if (!contextDrag) return;
    const rect = elements.mainContent.getBoundingClientRect();
    const height = Math.max(150, Math.min(rect.height - 220, rect.bottom - event.clientY));
    document.documentElement.style.setProperty("--context-height", height + "px");
  });
  window.addEventListener("pointerup", () => {
    if (!contextDrag) return;
    contextDrag = false;
    elements.mainResize.classList.remove("dragging");
    document.body.style.cursor = "";
    const height = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--context-height"));
    if (Number.isFinite(height)) localStorage.setItem("cm:contextHeight", String(Math.round(height)));
  });
}

function initKeyboard() {
  document.addEventListener("keydown", (event) => {
    if (isTypingTarget(event.target)) {
      if (event.key === "Escape" && event.target === elements.searchInput) {
        elements.searchInput.value = "";
        setFilter({ query: "" });
        renderSidebar(elements, sidebarHandlers);
      }
      return;
    }
    if (event.key === "/" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k")) {
      event.preventDefault();
      elements.searchInput.focus();
      elements.searchInput.select();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const list = visibleMessages();
      if (!list.length) return;
      event.preventDefault();
      const current = list.findIndex((item) => item.id === state.selectedId);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = current < 0 ? 0 : Math.max(0, Math.min(list.length - 1, current + delta));
      selectMessage(list[next].id);
      renderAll(true);
      return;
    }
  });
}

function applySimpleMode() {
  document.body.classList.add("simple-mode");
  state.sidebarTab = "messages";
  state.editorTab = "payload";
  state.contextTab = "context";
  setEditorTab("payload");
  setContextTab("context");
}

function boot() {
  initTheme();
  initDetails(elements, detailHandlers);
  initSidebarTabs();
  initFilters();
  initActions();
  initResize();
  initKeyboard();
  applySimpleMode();
  renderAll(true);
  initConnection();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
else boot();