import { bus, EVENTS } from "../core/events.js";

const DEMO_MESSAGES_URL = "http://localhost:3000/demo";

function queryParam(name) {
  try { return new URLSearchParams(location.search).get(name); }
  catch (error) { return null; }
}

function inspectedTabId() {
  try {
    const fromQuery = Number(queryParam("tabId"));
    if (Number.isInteger(fromQuery) && fromQuery > 0) return fromQuery;
    if (globalThis.chrome && chrome.devtools && chrome.devtools.inspectedWindow) {
      return chrome.devtools.inspectedWindow.tabId;
    }
  } catch (error) { /* ignore */ }
  return null;
}

export const isDemoMode = (() => {
  try {
    if (queryParam("demo") !== null) return true;
    /*
     * The panel used to live only inside DevTools. It now also opens as a
     * split-view tab or a popup window, where chrome.devtools does not exist.
     * The extension runtime, not the DevTools API, is the real signal.
     */
    return !(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  } catch (error) { return true; }
})();

export class Connection {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.port = null;
    this.tabId = inspectedTabId();
    this.pending = new Map();
    this.seq = 0;
    this.retry = 0;
    this.reconnectTimer = null;
    this.closed = false;
    this.demo = isDemoMode;
    this.demoMessages = [];
  }

  start() {
    if (this.demo) {
      this.emitStatus("Demo data", true);
      this.emitDemoSnapshot();
      return;
    }
    if (typeof this.tabId !== "number") {
      this.emitStatus("Open from the toolbar", false);
      return;
    }
    this.emitStatus("Connecting…", false);
    this.connect();
  }

  emitStatus(text, connected) {
    try { this.handlers.onStatus && this.handlers.onStatus(text, connected); } catch (error) { /* ignore */ }
    bus.emit(EVENTS.CONNECTION);
  }

  connect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    try {
      this.port = chrome.runtime.connect({ name: "cm-panel" });
    } catch (error) {
      this.emitStatus("Disconnected", false);
      this.scheduleReconnect();
      return;
    }
    this.retry = 0;
    this.port.onMessage.addListener((message) => this.onMessage(message));
    this.port.onDisconnect.addListener(() => {
      this.port = null;
      const error = chrome.runtime.lastError;
      this.emitStatus(error ? "Disconnected" : "Reconnecting…", false);
      this.failPending("The panel connection was closed");
      this.scheduleReconnect();
    });
    this.send("cm:hello", { inspectedTabId: this.tabId });
    this.emitStatus("Connected", true);
    this.requestFrames();
  }

  scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(8000, 600 * Math.pow(1.7, this.retry++));
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  send(type, payload = {}) {
    if (this.demo) {
      this.onDemoPanelMessage(type, payload);
      return true;
    }
    if (!this.port) return false;
    try {
      this.port.postMessage(Object.assign({ type }, payload));
      return true;
    } catch (error) {
      this.emitStatus("Disconnected", false);
      return false;
    }
  }

  onMessage(message) {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "snapshot":
        this.tabId = typeof message.inspectedTabId === "number" ? message.inspectedTabId : this.tabId;
        this.handlers.onSnapshot && this.handlers.onSnapshot(message);
        this.emitStatus("Connected", true);
        break;
      case "event":
        this.handlers.onEvent && this.handlers.onEvent(message.event);
        break;
      case "frame":
        this.handlers.onFrame && this.handlers.onFrame(message.frame);
        break;
      case "frames":
        this.handlers.onFrames && this.handlers.onFrames(message.frames || []);
        break;
      case "listeners":
        this.handlers.onListeners && this.handlers.onListeners(message.frameKey, message.listeners || []);
        break;
      case "cleared":
        this.handlers.onCleared && this.handlers.onCleared();
        break;
      case "paused":
        this.handlers.onPaused && this.handlers.onPaused(message.paused === true);
        break;
      case "tabs":
        this.handlers.onTabs && this.handlers.onTabs(message.tabs || []);
        break;
      case "tab":
        this.handlers.onTab && this.handlers.onTab(message.tab);
        break;
      case "toast":
        this.handlers.onToast && this.handlers.onToast(message.text, message.kind);
        break;
      case "commandResult":
        this.handlers.onCommandResult && this.handlers.onCommandResult(message.result);
        this.resolveCommand(message.result);
        break;
      case "commandError":
        this.handlers.onCommandError && this.handlers.onCommandError(message.requestId, message.error);
        this.rejectCommand(message.requestId, message.error);
        break;
      case "popup":
        this.handlers.onPopup && this.handlers.onPopup(message.popup);
        break;
      default:
        break;
    }
  }

  resolveCommand(result) {
    if (!result || !result.requestId) return;
    const pending = this.pending.get(result.requestId);
    if (!pending) return;
    this.pending.delete(result.requestId);
    clearTimeout(pending.timer);
    if (result.ok) pending.resolve(result.result || {});
    else pending.reject(new Error(result.error || "Command failed"));
  }

  rejectCommand(requestId, error) {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(new Error(error || "Command failed"));
  }

  failPending(reason) {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pending.delete(requestId);
    }
  }

  command(command) {
    const requestId = "cmd-" + (++this.seq) + "-" + Date.now();
    const payload = Object.assign({}, command, { requestId });
    if (this.handlers.onCommandStart) this.handlers.onCommandStart(payload);
    if (this.demo) {
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            const result = this.runDemoCommand(payload);
            resolve(result);
          } catch (error) { reject(error); }
        }, 140);
      });
    }
    if (!this.port) return Promise.reject(new Error("Not connected to the extension service worker"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("The page did not answer the command in time"));
      }, 8000);
      this.pending.set(requestId, { resolve, reject, timer });
      const sent = this.send("cm:command", { command: payload });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new Error("Not connected to the extension service worker"));
      }
    });
  }

  requestSnapshot() { this.send("cm:getSnapshot"); }
  requestFrames(tabId) { this.send("cm:requestFrames", { tabId: typeof tabId === "number" ? tabId : this.tabId }); }
  reinject(tabId) { this.send("cm:reinject", { tabId: typeof tabId === "number" ? tabId : this.tabId }); }
  clear() { this.send("cm:clear"); }
  pause(paused) { this.send("cm:pause", { paused }); }
  getTab(tabId) { this.send("cm:getTab", { tabId: typeof tabId === "number" ? tabId : this.tabId }); }

  async getInspectedTab() {
    if (this.demo) return { id: 1, url: DEMO_MESSAGES_URL, title: "Cross Messaging Demo" };
    return new Promise((resolve) => {
      try {
        chrome.tabs.get(this.tabId, (tab) => resolve(chrome.runtime.lastError ? null : tab || null));
      } catch (error) { resolve(null); }
    });
  }

  async openUrl(url) {
    if (!url) return;
    try {
      if (!this.demo && chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) { window.open(url, "_blank", "noopener,noreferrer"); }
  }

  /* -------------------------- demo fixtures -------------------------- */

  emitDemoSnapshot() {
    const tabId = 1;
    const frames = [
      { key: "1:0", tabId, frameId: 0, parentFrameId: -1, url: DEMO_MESSAGES_URL, origin: "http://localhost:3000", title: "Cross Messaging · Playground", path: [], connected: true, capabilities: { window: true, messagePort: true, broadcastChannel: true, worker: true, sharedWorker: true, serviceWorker: true } },
      { key: "1:1", tabId, frameId: 1, parentFrameId: 0, url: "http://localhost:3000/checkout", origin: "http://localhost:3000", title: "Checkout iframe", path: [0], connected: true },
      { key: "1:2", tabId, frameId: 2, parentFrameId: 0, url: "https://widgets.example.test/embed", origin: "https://widgets.example.test", title: "Payment widget", path: [1], connected: true },
      { key: "1:3", tabId, frameId: 3, parentFrameId: 2, url: "https://widgets.example.test/embed/frame", origin: "https://widgets.example.test", title: "Nested widget frame", path: [1, 0], connected: false }
    ];
    const base = Date.now() - 42000;
    const make = (offset, patch) => Object.assign({
      id: "demo-" + offset,
      type: "message",
      channel: "window",
      direction: "out",
      ts: base + offset,
      frame: frames[0],
      frameKey: "1:0",
      source: { kind: "self", path: [], href: DEMO_MESSAGES_URL, origin: "http://localhost:3000" },
      target: { kind: "window", path: [0], href: "http://localhost:3000/checkout", origin: "http://localhost:3000" },
      sourceFrameKey: "1:0",
      targetFrameKey: "1:1",
      targetOrigin: "http://localhost:3000",
      dataKind: "object",
      status: "sent",
      meta: { action: "call", targetHref: "http://localhost:3000/checkout" },
      tabId: 1,
      frameId: 0,
      tabUrl: DEMO_MESSAGES_URL,
      size: 180,
      preview: "",
      data: {},
      rawText: "",
      ports: [],
      transfer: []
    }, patch);
    const messages = [
      make(0, { data: { type: "checkout:init", orderId: "ord_8f21", amount: 129.9, currency: "USD" }, preview: '{"type":"checkout:init","orderId":"ord_8f21","amount":129.9,"currency":"USD"}' }),
      make(24, { direction: "in", frameKey: "1:1", frameId: 1, sourceFrameKey: "1:0", targetFrameKey: "1:1", source: { kind: "window", path: [], href: DEMO_MESSAGES_URL, origin: "http://localhost:3000" }, target: { kind: "self", path: [0], href: "http://localhost:3000/checkout", origin: "http://localhost:3000" }, status: "delivered", data: { type: "checkout:init", orderId: "ord_8f21", amount: 129.9, currency: "USD" }, preview: '{"type":"checkout:init","orderId":"ord_8f21","amount":129.9,"currency":"USD"}' }),
      make(140, { channel: "port", frameKey: "1:1", frameId: 1, source: { kind: "port", id: "port-a1b2c3", channelId: "channel-77" }, target: { kind: "port", id: "port-d4e5f6", channelId: "channel-77" }, sourceFrameKey: "1:1", targetFrameKey: "1:1", data: { id: 1, method: "ping", params: { cart: ["sku_11", "sku_42"] } }, preview: '{"id":1,"method":"ping","params":{"cart":["sku_11","sku_42"]}}', meta: { portId: "port-a1b2c3", channelId: "channel-77", peerPortId: "port-d4e5f6" } }),
      make(260, { direction: "in", channel: "port", frameKey: "1:1", frameId: 1, source: { kind: "port", id: "port-d4e5f6", channelId: "channel-77" }, target: { kind: "port", id: "port-a1b2c3", channelId: "channel-77" }, sourceFrameKey: "1:1", targetFrameKey: "1:1", status: "delivered", data: { id: 1, result: "pong", ts: 1710000000 }, preview: '{"id":1,"result":"pong","ts":1710000000}', meta: { portId: "port-a1b2c3", channelId: "channel-77", peerPortId: "port-d4e5f6" } }),
      make(420, { direction: "in", frameKey: "1:0", frameId: 0, source: { kind: "window", path: [1], href: "https://widgets.example.test/embed", origin: "https://widgets.example.test" }, target: { kind: "self", path: [], href: DEMO_MESSAGES_URL, origin: "http://localhost:3000" }, sourceFrameKey: "1:2", targetFrameKey: "1:0", status: "delivered", data: { type: "payment:ready", token: "tok_demo_51Hx", methods: ["card", "applepay"] }, preview: '{"type":"payment:ready","token":"tok_demo_51Hx","methods":["card","applepay"]}', meta: { origin: "https://widgets.example.test", sourceKind: "window" } }),
      make(610, { channel: "broadcast", frameKey: "1:0", frameId: 0, source: { kind: "broadcast", name: "cart" }, target: { kind: "broadcast", name: "cart" }, data: { type: "cart:updated", items: 3, total: 88.5 }, preview: '{"type":"cart:updated","items":3,"total":88.5}', meta: { channelName: "cart" } }),
      make(760, { channel: "worker", frameKey: "1:0", frameId: 0, source: { kind: "self", path: [], href: DEMO_MESSAGES_URL }, target: { kind: "worker", id: "worker-9f", href: "http://localhost:3000/worker.js" }, data: { task: "resize", width: 1280, height: 720 }, preview: '{"task":"resize","width":1280,"height":720}', meta: { workerId: "worker-9f", workerUrl: "http://localhost:3000/worker.js", workerKind: "worker" } }),
      make(910, { direction: "in", channel: "worker", frameKey: "1:0", frameId: 0, source: { kind: "worker", id: "worker-9f", href: "http://localhost:3000/worker.js" }, target: { kind: "self", path: [], href: DEMO_MESSAGES_URL }, status: "delivered", data: { task: "resize", ok: true, bytes: 2048 }, preview: '{"task":"resize","ok":true,"bytes":2048}', meta: { workerId: "worker-9f" } }),
      make(1080, { direction: "in", channel: "serviceWorker", frameKey: "1:0", frameId: 0, source: { kind: "serviceWorker", href: DEMO_MESSAGES_URL + "/sw.js" }, target: { kind: "self", path: [], href: DEMO_MESSAGES_URL }, status: "delivered", data: { type: "sync:complete", at: 1710001111 }, preview: '{"type":"sync:complete","at":1710001111}', meta: {} }),
      make(1250, { channel: "window", frameKey: "1:0", frameId: 0, data: { type: "checkout:complete", orderId: "ord_8f21" }, preview: '{"type":"checkout:complete","orderId":"ord_8f21"}', status: "error", error: "DataCloneError: Failed to execute 'postMessage' on 'Window': A function could not be cloned." }),
      make(1450, { channel: "window", frameKey: "1:2", frameId: 2, source: { kind: "window", path: [1], href: "https://widgets.example.test/embed", origin: "https://widgets.example.test" }, target: { kind: "window", path: [1, 0], href: "https://widgets.example.test/embed/frame", origin: "https://widgets.example.test" }, sourceFrameKey: "1:2", targetFrameKey: "1:3", targetOrigin: "https://widgets.example.test", data: { type: "widget:mount", theme: "dark", locale: "en-US" }, preview: '{"type":"widget:mount","theme":"dark","locale":"en-US"}' }),
      make(1640, { direction: "in", channel: "broadcast", frameKey: "1:0", frameId: 0, source: { kind: "broadcast", name: "auth" }, target: { kind: "broadcast", name: "auth" }, status: "delivered", data: { type: "auth:refresh", expiresIn: 3600 }, preview: '{"type":"auth:refresh","expiresIn":3600}' })
    ];
    for (const message of messages) {
      message.dataKind = Array.isArray(message.data) ? "array" : typeof message.data === "object" && message.data !== null ? "object" : typeof message.data;
      message.rawText = JSON.stringify(message.data, null, 2);
      message.size = JSON.stringify(message.data).length;
    }
    this.demoMessages = messages;
    this.demoFrames = frames;
    this.handlers.onSnapshot && this.handlers.onSnapshot({
      type: "snapshot",
      version: "1.0.0-demo",
      paused: false,
      events: messages,
      frames,
      tabs: [{ id: 1, windowId: 1, active: true, url: DEMO_MESSAGES_URL, title: "Cross Messaging · Playground" }],
      inspectedTabId: 1
    });
    this.emitStatus("Demo data", true);
  }

  onDemoPanelMessage(type, payload) {
    if (type === "cm:clear") {
      this.demoMessages = [];
      this.handlers.onCleared && this.handlers.onCleared();
    } else if (type === "cm:pause") {
      this.handlers.onPaused && this.handlers.onPaused(payload.paused === true);
    } else if (type === "cm:requestFrames") {
      this.handlers.onFrames && this.handlers.onFrames(this.demoFrames || []);
    } else if (type === "cm:getSnapshot") {
      this.emitDemoSnapshot();
    } else if (type === "cm:reinject") {
      this.handlers.onToast && this.handlers.onToast("Demo mode: the agent is already attached to every frame", "ok");
    }
  }

  runDemoCommand(command) {
    if (command.action === "ping") return { frame: {}, listeners: [] };
    if (command.action === "clearCache") return { cleared: true };
    if (command.action !== "send") throw new Error("Unsupported command: " + command.action);
    const original = this.demoMessages.find((message) => message.id === command.eventId) || null;
    const now = Date.now();
    const text = command.payload && command.payload.text;
    const mode = command.payload && command.payload.mode;
    let data = text;
    if (mode === "json") data = JSON.parse(text);
    else if (mode === "number") data = Number(text);
    else if (mode === "boolean") data = String(text) === "true";
    else if (mode === "null") data = null;
    else if (mode === "undefined") data = undefined;
    else if (mode === "original") data = original ? original.data : null;
    const event = {
      id: "demo-send-" + now,
      type: "message",
      channel: command.via || (original && original.channel) || "window",
      direction: "out",
      ts: now,
      frame: original ? original.frame : null,
      frameKey: original ? original.frameKey : "1:0",
      tabId: 1,
      frameId: original ? original.frameId : 0,
      tabUrl: DEMO_MESSAGES_URL,
      source: original ? original.source : { kind: "self", path: [], href: DEMO_MESSAGES_URL, origin: "http://localhost:3000" },
      target: original ? original.target : { kind: "window", path: [], href: DEMO_MESSAGES_URL, origin: "http://localhost:3000" },
      sourceFrameKey: original ? original.sourceFrameKey : "1:0",
      targetFrameKey: original ? original.targetFrameKey : "1:0",
      targetOrigin: original ? original.targetOrigin : "*",
      data,
      dataKind: data === null ? "null" : Array.isArray(data) ? "array" : typeof data,
      preview: typeof data === "string" ? data : String(safeJsonDemo(data)),
      rawText: typeof data === "string" ? data : String(safeJsonDemo(data, 2)),
      size: typeof data === "string" ? data.length : String(safeJsonDemo(data)).length,
      status: "sent",
      ports: [],
      transfer: [],
      meta: { action: "send", demo: true, replyTo: command.replyTo || null, replayOf: command.eventId || null }
    };
    this.demoMessages.push(event);
    this.handlers.onEvent && this.handlers.onEvent(event);
    return { eventId: event.id, demo: true };
  }
}
function safeJsonDemo(value, indent) {
  try { return JSON.stringify(value, null, indent); } catch (error) { return String(value); }
}