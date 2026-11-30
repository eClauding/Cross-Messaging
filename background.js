/*
 * Cross Messaging - MV3 service worker
 *
 * Acts as the frame-aware router between page agents and DevTools panels.
 * It keeps a bounded live capture buffer and resolves frame paths so outgoing,
 * delivered, and replayed messages can be paired in the UI.
 */
"use strict";

var VERSION = "1.0.0";
var MAX_EVENTS = 2500;
var MAX_STORE_BYTES = 40 * 1024 * 1024;
var MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
var PERSIST_KEY = "cm:buffer:v1";
var PERSIST_SESSION_KEY = "cm:buffer-session:v1";
var PERSIST_DELAY = 500;

var panels = new Set();
var frames = new Map();
var events = [];
var storedBytes = 0;
var tabs = new Map();
var pausedAll = false;
var pausedTabs = new Set();
var injectionInFlight = new Set();
var stateLoaded = false;
var loadPromise = null;
var persistTimer = null;
var persistInFlight = false;
var persistDirty = false;
var persistEventLimit = 0;
var pauseTouched = false;
var activeSessionId = null;

function now() { return Date.now(); }

function randomId() {
  try { return crypto.randomUUID(); } catch (error) { return "ev-" + now() + "-" + Math.random().toString(16).slice(2); }
}

function keyFor(tabId, frameId) {
  return String(tabId) + ":" + String(frameId);
}

function splitKey(key) {
  if (!key) return { tabId: null, frameId: null };
  var parts = String(key).split(":");
  return { tabId: Number(parts[0]), frameId: Number(parts[1]) };
}

function inspectedTabId(port) {
  return port && typeof port.__inspectedTabId === "number" ? port.__inspectedTabId : null;
}

function messageTabId(message) {
  if (!message || typeof message !== "object") return null;
  if (typeof message.tabId === "number") return message.tabId;
  if (message.frame && typeof message.frame.tabId === "number") return message.frame.tabId;
  if (message.event && typeof message.event.tabId === "number") return message.event.tabId;
  if (message.result && typeof message.result.tabId === "number") return message.result.tabId;
  if (message.popup && typeof message.popup.tabId === "number") return message.popup.tabId;
  if (message.detail && typeof message.detail.tabId === "number") return message.detail.tabId;
  return null;
}

function isPaused(tabId) {
  return pausedAll || (typeof tabId === "number" && pausedTabs.has(tabId));
}

/*
 * A DevTools panel is bound to one inspected tab. Without this filter every
 * open panel receives every tab's traffic, mixing unrelated frames and
 * messages into the inspected page's timeline (and leaking other tabs' data
 * into a panel that should only describe its own tab).
 */
function broadcast(message, except) {
  var tabId = messageTabId(message);
  panels.forEach(function (port) {
    if (port === except) return;
    var wanted = inspectedTabId(port);
    if (wanted !== null && tabId !== null && tabId !== wanted) return;
    try { port.postMessage(message); }
    catch (error) { panels.delete(port); }
  });
}

function safeTab(tab) {
  if (!tab) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: tab.active,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title || "",
    favIconUrl: tab.favIconUrl || "",
    status: tab.status || ""
  };
}

function refreshTabs() {
  try {
    chrome.tabs.query({}, function (list) {
      if (chrome.runtime.lastError) return;
      (list || []).forEach(function (tab) {
        if (tab && typeof tab.id === "number") tabs.set(tab.id, safeTab(tab));
      });
      broadcast({ type: "tabs", tabs: Array.from(tabs.values()) });
    });
  } catch (error) { /* ignore */ }
}

function upsertFrame(tabId, frameId, patch) {
  if (typeof tabId !== "number" || typeof frameId !== "number") return null;
  var key = keyFor(tabId, frameId);
  var current = frames.get(key) || {
    key: key,
    tabId: tabId,
    frameId: frameId,
    parentFrameId: null,
    url: "",
    origin: "null",
    title: "",
    path: null,
    connected: false,
    capabilities: null,
    updatedAt: now()
  };
  if (patch) {
    Object.keys(patch).forEach(function (property) {
      if (patch[property] !== undefined) current[property] = patch[property];
    });
  }
  current.updatedAt = now();
  frames.set(key, current);
  schedulePersist();
  return current;
}

function findFrameByPath(tabId, path) {
  if (!Array.isArray(path)) return null;
  var wanted = path.join(".");
  var found = null;
  frames.forEach(function (frame) {
    if (found || frame.tabId !== tabId || !Array.isArray(frame.path)) return;
    if (frame.path.join(".") === wanted) found = frame;
  });
  return found;
}

function findFrameByHref(tabId, href) {
  if (!href) return null;
  var normalized = String(href).replace(/#.*$/, "");
  var found = null;
  frames.forEach(function (frame) {
    if (found || frame.tabId !== tabId) return;
    if (String(frame.url || "").replace(/#.*$/, "") === normalized) found = frame;
  });
  return found;
}

function resolveFrameKey(tabId, descriptor) {
  if (!descriptor || typeof descriptor !== "object") return null;
  if (Array.isArray(descriptor.path)) {
    var byPath = findFrameByPath(tabId, descriptor.path);
    /*
     * A stored path can lag a DOM reorder. Only trust it when the URL agrees
     * with the live descriptor; otherwise the path may name a sibling.
     */
    if (byPath) {
      var normalized = function (value) { return String(value || "").replace(/#.*$/, ""); };
      if (!descriptor.href || normalized(byPath.url) === normalized(descriptor.href)) return byPath.key;
    }
  }
  if (descriptor.href) {
    var byHref = findFrameByHref(tabId, descriptor.href);
    if (byHref) return byHref.key;
  }
  return null;
}

function previousPathFor(tabId, frameId) {
  var frame = frames.get(keyFor(tabId, frameId));
  return frame && Array.isArray(frame.path) ? frame.path.slice() : null;
}

function applyDocumentChange(detail) {
  if (!detail || typeof detail.tabId !== "number") return null;
  var existing = frames.get(keyFor(detail.tabId, detail.frameId));
  var sameDocument = existing && detail.documentId && existing.documentId === detail.documentId;
  var patch = {
    tabId: detail.tabId,
    frameId: detail.frameId,
    parentFrameId: detail.parentFrameId,
    url: detail.url || (existing && existing.url) || "",
    documentId: detail.documentId || null,
    origin: detail.url ? safeOrigin(detail.url) : (existing && existing.origin) || "null",
    connected: sameDocument ? existing.connected : false,
    path: sameDocument && existing ? existing.path : null,
    title: sameDocument && existing ? existing.title : "",
    listeners: sameDocument && existing ? existing.listeners : []
  };
  if (existing && existing.documentId && detail.documentId && existing.documentId !== detail.documentId) {
    patch.capabilities = null;
  }
  return upsertFrame(detail.tabId, detail.frameId, patch);
}

function safeOrigin(url) {
  try { return new URL(url).origin; } catch (error) { return "null"; }
}

function eventBytes(event) {
  return Math.max(1000, Number(event && event.size || 0) + 2500);
}

function trimStoredEvents() {
  while ((events.length > MAX_EVENTS || storedBytes > MAX_STORE_BYTES) && events.length) {
    var removed = events.shift();
    storedBytes -= eventBytes(removed);
  }
  if (storedBytes < 0) storedBytes = 0;
}

function storeEvent(event) {
  events.push(event);
  storedBytes += eventBytes(event);
  trimStoredEvents();
  schedulePersist();
}

/*
 * The MV3 worker can be terminated at any time. The live route references are
 * intentionally not serializable, but the captured history and the frame tree
 * are: keep them in extension storage and restore them when the worker wakes.
 *
 * A marker in chrome.storage.session identifies this browser session. Session
 * storage survives worker suspension but is cleared when the browser exits, so
 * stale captures from an earlier browser session are not resurrected. Local
 * storage is used for the payload because it can hold the full 40 MB buffer.
 */
function schedulePersist() {
  if (!stateLoaded || persistTimer) return;
  persistTimer = setTimeout(function () {
    persistTimer = null;
    persistState();
  }, PERSIST_DELAY);
}

function persistableFrames() {
  return Array.from(frames.values()).map(function (frame) {
    var copy = Object.assign({}, frame);
    /*
     * Listener source strings are large and are re-sent by each live agent
     * when it reconnects. Keeping them in the persistence payload can consume
     * the whole quota by itself, causing every save to fail even after events
     * have been trimmed.
     */
    delete copy.listeners;
    return copy;
  });
}

function persistPayload(eventList) {
  return {
    v: 1,
    sessionId: activeSessionId,
    savedAt: now(),
    events: eventList.slice(),
    frames: persistableFrames(),
    pausedAll: pausedAll,
    pausedTabs: Array.from(pausedTabs)
  };
}

function persistState(limit) {
  if (!stateLoaded) return;
  if (persistInFlight) {
    persistDirty = true;
    return;
  }
  var wanted = typeof limit === "number" ? limit : persistEventLimit;
  var list = wanted > 0 && events.length > wanted
    ? events.slice(events.length - wanted)
    : events;
  var dirtyBefore = persistDirty;
  persistInFlight = true;
  persistDirty = false;
  var bag = {};
  bag[PERSIST_KEY] = persistPayload(list);
  try {
    chrome.storage.local.set(bag, function () {
      var error = chrome.runtime.lastError;
      persistInFlight = false;
      if (error) persistDirty = persistDirty || dirtyBefore;
      if (error && list.length > 1) {
        /*
         * Older Chrome versions without unlimitedStorage can reject a large
         * payload. Keep the in-memory buffer intact and persist a smaller
         * recent slice instead of failing forever.
         */
        persistEventLimit = Math.max(1, Math.floor(list.length / 2));
        persistState(persistEventLimit);
        return;
      }
      if (persistDirty) schedulePersist();
    });
  } catch (error) {
    persistInFlight = false;
    persistDirty = persistDirty || dirtyBefore;
    if (persistDirty) schedulePersist();
  }
}

function readStored(area, key) {
  return new Promise(function (resolve) {
    if (!area || typeof area.get !== "function") {
      resolve(null);
      return;
    }
    try {
      area.get(key, function (result) {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(result || null);
      });
    } catch (error) {
      resolve(null);
    }
  });
}

function applyPersistedState(data) {
  if (!data || data.v !== 1) return;
  var restoredEvents = Array.isArray(data.events) ? data.events : [];
  var currentIds = new Set(events.map(function (event) { return event.id; }));
  var seen = new Set();
  var merged = [];
  restoredEvents.forEach(function (event) {
    if (!event || typeof event !== "object" || !event.id || typeof event.tabId !== "number") return;
    if (currentIds.has(event.id) || seen.has(event.id)) return;
    seen.add(event.id);
    merged.push(event);
  });
  events = merged.concat(events);
  storedBytes = events.reduce(function (sum, event) { return sum + eventBytes(event); }, 0);
  trimStoredEvents();

  (Array.isArray(data.frames) ? data.frames : []).forEach(function (frame) {
    if (!frame || typeof frame.tabId !== "number" || typeof frame.frameId !== "number") return;
    var key = keyFor(frame.tabId, frame.frameId);
    var current = frames.get(key);
    if (!current) {
      frame.key = key;
      /*
       * The old worker's ports are gone. Mark restored frames disconnected so
       * the next panel connection re-injects the bridge/agent instead of
       * trusting a connection that no longer exists.
       */
      frame.connected = false;
      frames.set(key, frame);
      return;
    }
    if (!current.path && Array.isArray(frame.path)) current.path = frame.path;
    if (!current.url && frame.url) current.url = frame.url;
    if (!current.origin && frame.origin) current.origin = frame.origin;
    if (!current.title && frame.title) current.title = frame.title;
    if (!current.documentId && frame.documentId) current.documentId = frame.documentId;
    if (!current.capabilities && frame.capabilities) current.capabilities = frame.capabilities;
  });

  if (!pauseTouched) {
    pausedAll = data.pausedAll === true;
    pausedTabs = new Set((Array.isArray(data.pausedTabs) ? data.pausedTabs : []).filter(function (tabId) {
      return typeof tabId === "number";
    }));
  }
}

function pruneClosedTabs() {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = setTimeout(finish, 1000);
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    }
    try {
      chrome.tabs.query({}, function (list) {
        if (chrome.runtime.lastError || !list || !list.length) {
          finish();
          return;
        }
        var live = new Set();
        list.forEach(function (tab) {
          if (tab && typeof tab.id === "number") live.add(tab.id);
        });
        frames.forEach(function (frame, key) {
          if (!live.has(frame.tabId)) frames.delete(key);
        });
        events = events.filter(function (event) { return live.has(event.tabId); });
        pausedTabs.forEach(function (tabId) {
          if (!live.has(tabId)) pausedTabs.delete(tabId);
        });
        storedBytes = events.reduce(function (sum, event) { return sum + eventBytes(event); }, 0);
        finish();
      });
    } catch (error) {
      finish();
    }
  });
}

function restoreState() {
  var local = readStored(chrome.storage && chrome.storage.local, PERSIST_KEY);
  var session = chrome.storage && chrome.storage.session
    ? readStored(chrome.storage.session, PERSIST_SESSION_KEY)
    : Promise.resolve(null);
  return Promise.all([local, session]).then(function (results) {
    var stored = results[0] && results[0][PERSIST_KEY];
    var marker = results[1] && results[1][PERSIST_SESSION_KEY];
    var sameSession = true;
    if (chrome.storage && chrome.storage.session) {
      if (typeof marker !== "string" || !marker) {
        sameSession = false;
        marker = randomId();
        try {
          var bag = {};
          bag[PERSIST_SESSION_KEY] = marker;
          chrome.storage.session.set(bag);
        } catch (error) { /* ignore */ }
      } else if (stored && stored.sessionId && stored.sessionId !== marker) {
        sameSession = false;
      }
      activeSessionId = marker;
    }
    if (sameSession && stored) applyPersistedState(stored);
    stateLoaded = true;
    return pruneClosedTabs().then(function () {
      schedulePersist();
      return true;
    });
  }).catch(function () {
    stateLoaded = true;
    schedulePersist();
    return false;
  });
}

function enrichMessage(message, sender) {
  if (!message) return null;
  var tabId = sender && sender.tab && sender.tab.id;
  var senderFrameId = sender && sender.frameId;
  /*
   * sender.frameId is authoritative: it is the frame that actually sent the
   * record. Resolving the frame by path could pick a sibling when the DOM
   * order changed, silently attributing a message to the wrong frame.
   */
  var frameId = typeof senderFrameId === "number" ? senderFrameId : 0;
  var key = keyFor(tabId, frameId);
  if (message.frame && Array.isArray(message.frame.path)) {
    var captured = frames.get(key);
    var nextHref = message.frame.href || "";
    var pathChanged = !captured || !captured.path || captured.path.join(".") !== message.frame.path.join(".");
    var hrefChanged = nextHref && captured && captured.url !== nextHref;
    if (pathChanged || hrefChanged) {
      var updated = upsertFrame(tabId, frameId, {
        path: message.frame.path,
        url: nextHref || (captured && captured.url) || "",
        origin: message.frame.origin || (captured && captured.origin) || "null",
        title: message.frame.title || (captured && captured.title) || ""
      });
      if (updated) broadcast({ type: "frame", frame: updated });
    }
  }
  var event = Object.assign({}, message);
  event.id = event.id || randomId();
  event.tabId = tabId;
  event.frameId = frameId;
  event.frameKey = key;
  event.captureFrameId = senderFrameId;
  event.captureFrameKey = keyFor(tabId, senderFrameId);
  event.documentId = sender && sender.documentId || null;
  event.receivedAt = now();
  var frame = frames.get(key);
  event.tabUrl = frame && frame.url || (sender && sender.tab && sender.tab.url) || "";
  event.sourceFrameKey = event.source ? resolveFrameKey(tabId, event.source) : null;
  event.targetFrameKey = event.target ? resolveFrameKey(tabId, event.target) : null;
  if (event.sourceFrameKey) {
    var sourceParts = splitKey(event.sourceFrameKey);
    event.sourceFrameId = sourceParts.frameId;
    event.sourceTabId = sourceParts.tabId;
  }
  if (event.targetFrameKey) {
    var targetParts = splitKey(event.targetFrameKey);
    event.targetFrameId = targetParts.frameId;
    event.targetTabId = targetParts.tabId;
  }
  if (event.source && event.source.origin && !event.sourceFrameKey) {
    event.sourceOrigin = event.source.origin;
  }
  return event;
}

function handleAgentRecord(record, sender) {
  if (!record || record.cm !== 1) return;
  if (!sender || sender.id !== chrome.runtime.id) return;
  var tabId = sender.tab && sender.tab.id;
  var frameId = sender.frameId;
  if (typeof tabId !== "number" || typeof frameId !== "number") return;
  var key = keyFor(tabId, frameId);

  if (record.type === "ready" || record.type === "frame") {
    var meta = record.meta || record;
    var frame = upsertFrame(tabId, frameId, {
      url: meta.url || meta.href || "",
      origin: meta.origin || "null",
      title: meta.title || "",
      path: Array.isArray(meta.path) ? meta.path : previousPathFor(tabId, frameId),
      connected: true,
      capabilities: record.capabilities || (frames.get(key) && frames.get(key).capabilities) || null,
      documentId: sender.documentId || null,
      isTop: meta.top === true,
      referrer: meta.referrer || "",
      lastReadyAt: now()
    });
    broadcast({ type: "frame", frame: frame });
    return;
  }

  if (record.type === "listeners") {
    var listenerList = (Array.isArray(record.listeners) ? record.listeners : []).map(function (listener) {
      return Object.assign({ frameKey: key }, listener);
    });
    var listenerFrame = upsertFrame(tabId, frameId, {
      listeners: listenerList,
      connected: true
    });
    broadcast({ type: "listeners", frameKey: key, listeners: listenerFrame.listeners, frame: listenerFrame });
    return;
  }

  if (record.type === "popup") {
    broadcast({ type: "popup", popup: record.popup, tabId: tabId, frameId: frameId });
    return;
  }

  if (record.type === "command") {
    broadcast({ type: "commandResult", result: record, tabId: tabId, frameId: frameId });
    return;
  }

  if (record.type === "message") {
    if (isPaused(tabId)) return;
    var event = enrichMessage(record.message, sender);
    if (!event) return;
    storeEvent(event);
    broadcast({ type: "event", event: event });
  }
}

function getFrameList(tabId) {
  var list = [];
  frames.forEach(function (frame) {
    if (typeof tabId === "number" && frame.tabId !== tabId) return;
    list.push(frame);
  });
  list.sort(function (a, b) {
    if (a.tabId !== b.tabId) return a.tabId - b.tabId;
    var left = Array.isArray(a.path) ? a.path : null;
    var right = Array.isArray(b.path) ? b.path : null;
    if (!left && !right) return a.frameId - b.frameId;
    if (!left) return 1;
    if (!right) return -1;
    for (var i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    if (left.length !== right.length) return left.length - right.length;
    return a.frameId - b.frameId;
  });
  return list;
}

function snapshotFor(port) {
  var inspected = inspectedTabId(port);
  var selected = inspected === null
    ? events.slice()
    : events.filter(function (event) { return event.tabId === inspected; });
  var total = 0;
  var output = [];
  for (var i = selected.length - 1; i >= 0; i--) {
    var candidate = selected[i];
    var size = eventBytes(candidate);
    if (output.length && total + size > MAX_SNAPSHOT_BYTES) break;
    output.unshift(candidate);
    total += size;
  }
  return {
    type: "snapshot",
    version: VERSION,
    at: now(),
    paused: isPaused(inspected),
    events: output,
    frames: getFrameList(inspected === null ? undefined : inspected),
    tabs: Array.from(tabs.values()),
    inspectedTabId: inspected
  };
}

function sendSnapshot(port) {
  try { port.postMessage(snapshotFor(port)); } catch (error) { panels.delete(port); }
}

function callbackPromise(invoker) {
  return new Promise(function (resolve, reject) {
    try {
      invoker(function (result) {
        var error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
    } catch (error) { reject(error); }
  });
}

function getAllFrames(tabId) {
  return callbackPromise(function (done) {
    chrome.webNavigation.getAllFrames({ tabId: tabId }, done);
  }).then(function (list) {
    return list || [];
  }).catch(function () { return []; });
}

function rebuildPathsFromParents(tabId) {
  var list = getFrameList(tabId);
  var byId = new Map();
  list.forEach(function (frame) { byId.set(frame.frameId, frame); });
  function pathFor(frame, guard) {
    if (!frame || guard > 64 || frame.parentFrameId === -1 || frame.parentFrameId === null || frame.parentFrameId === undefined) return [];
    var parent = byId.get(frame.parentFrameId);
    if (!parent) return frame.path || [];
    var parentPath = parent.path && parent.path.length ? parent.path : pathFor(parent, guard + 1);
    var index = 0;
    var siblings = list.filter(function (candidate) { return candidate.parentFrameId === frame.parentFrameId; });
    siblings.sort(function (a, b) { return a.frameId - b.frameId; });
    index = siblings.findIndex(function (candidate) { return candidate.frameId === frame.frameId; });
    return parentPath.concat([Math.max(0, index)]);
  }
  /*
   * A cached path goes stale when a sibling frame is removed: Chrome shifts
   * the remaining window.frames indices down. Validate each path against the
   * current sibling count and drop duplicates, then rebuild only the invalid
   * entries (valid agent-reported paths are kept as-is).
   */
  var siblingsByParent = new Map();
  list.forEach(function (frame) {
    var key = String(frame.parentFrameId);
    if (!siblingsByParent.has(key)) siblingsByParent.set(key, []);
    siblingsByParent.get(key).push(frame);
  });
  var seen = new Set();
  list.forEach(function (frame) {
    if (frame.parentFrameId === -1) { frame.path = []; return; }
    var siblings = siblingsByParent.get(String(frame.parentFrameId)) || [];
    var index = Array.isArray(frame.path) && frame.path.length ? frame.path[frame.path.length - 1] : -1;
    var duplicate = false;
    if (Array.isArray(frame.path) && frame.path.length) {
      var signature = frame.path.join("/");
      duplicate = seen.has(signature);
      seen.add(signature);
    }
    if (!Array.isArray(frame.path) || !frame.path.length || index < 0 || index >= siblings.length || duplicate) {
      frame.path = pathFor(frame, 0);
    }
  });
}

function hydrateFrames(tabId) {
  return getAllFrames(tabId).then(function (list) {
    if (list.length) {
      var live = new Set(list.map(function (frame) { return frame.frameId; }));
      Array.from(frames.keys()).forEach(function (key) {
        var entry = frames.get(key);
        if (entry && entry.tabId === tabId && !live.has(entry.frameId)) {
          frames.delete(key);
          schedulePersist();
        }
      });
    }
    list.forEach(function (frame) {
      var existing = frames.get(keyFor(tabId, frame.frameId));
      upsertFrame(tabId, frame.frameId, {
        parentFrameId: frame.parentFrameId,
        url: frame.url || (existing && existing.url) || "",
        origin: safeOrigin(frame.url),
        documentId: frame.documentId || (existing && existing.documentId) || null,
        path: existing && existing.path || null,
        connected: existing ? existing.connected : false
      });
    });
    rebuildPathsFromParents(tabId);
    broadcast({ type: "frames", frames: getFrameList(tabId), tabId: tabId });
    return getFrameList(tabId);
  });
}

function probeFrame(tabId, frameId) {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = setTimeout(function () { finish(false); }, 1000);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(!!ok);
    }
    try {
      chrome.tabs.sendMessage(tabId, { cm: 1, kind: "cm:probe" }, { frameId: frameId }, function (response) {
        var error = chrome.runtime.lastError;
        finish(!error && !!(response && response.ok));
      });
    } catch (error) {
      finish(false);
    }
  });
}

function injectExistingFrames(tabId, verifyConnected) {
  if (injectionInFlight.has(tabId)) return Promise.resolve(false);
  var candidates = [];
  frames.forEach(function (frame) {
    if (frame.tabId === tabId) candidates.push(frame);
  });
  var check = Promise.resolve();
  if (verifyConnected) {
    /*
     * A cached connected flag is not proof that the MAIN-world agent is still
     * alive; page code can call its destroy() hook. Ask each agent over the
     * private bridge port before deciding which frames need re-injection, so a
     * dead agent is revived without destroying healthy frames and their
     * captured MessagePort/Worker references.
     */
    check = Promise.all(candidates.map(function (frame) {
      if (!frame.connected) return null;
      return probeFrame(tabId, frame.frameId).then(function (ok) {
        if (!ok) frame.connected = false;
      });
    }));
  }
  return check.then(function () {
    if (verifyConnected) broadcast({ type: "frames", frames: getFrameList(tabId), tabId: tabId });
    var total = candidates.length;
    var missing = candidates.filter(function (frame) { return !frame.connected; }).map(function (frame) { return frame.frameId; });
    if (total > 0 && !missing.length) return false;
    /*
     * Inject only frames that have no live agent. Re-injecting every frame in a
     * partially instrumented tab destroys working agents and their live port /
     * worker references, which breaks replay for traffic that was already
     * captured.
     */
    var target = total > 0 ? { tabId: tabId, frameIds: missing } : { tabId: tabId, allFrames: true };
    injectionInFlight.add(tabId);
    return callbackPromise(function (done) {
      chrome.scripting.executeScript({ target: target, files: ["content/bridge.js"], world: "ISOLATED", injectImmediately: true }, done);
    }).catch(function () { /* protected frame */ })
      .then(function () {
        return callbackPromise(function (done) {
          chrome.scripting.executeScript({ target: target, files: ["content/agent.js"], world: "MAIN", injectImmediately: true }, done);
        }).catch(function () { /* protected frame */ });
      })
      .then(function () {
        injectionInFlight.delete(tabId);
        return true;
      }, function () {
        injectionInFlight.delete(tabId);
        return false;
      });
  });
}

function frameForCommand(command, fallbackTabId) {
  var eventId = command && command.eventId;
  if (eventId) {
    for (var i = events.length - 1; i >= 0; i--) {
      if (events[i].id === eventId) return { tabId: events[i].tabId, frameId: events[i].frameId };
    }
  }
  if (command && typeof command.tabId === "number" && typeof command.frameId === "number") {
    return { tabId: command.tabId, frameId: command.frameId };
  }
  if (typeof fallbackTabId === "number") return { tabId: fallbackTabId, frameId: 0 };
  return null;
}

function sendCommand(port, message) {
  var command = message.command || {};
  var target = frameForCommand(command, port && port.__inspectedTabId);
  if (!target) {
    port.postMessage({ type: "commandError", requestId: command.requestId, error: "No target frame for command" });
    return;
  }
  if (port && typeof port.__inspectedTabId === "number" && target.tabId !== port.__inspectedTabId) {
    port.postMessage({ type: "commandError", requestId: command.requestId, error: "Command targets a different tab than this panel" });
    return;
  }
  command.requestId = command.requestId || randomId();
  try {
    chrome.tabs.sendMessage(target.tabId, { cm: 1, kind: "cm:command", command: command }, { frameId: target.frameId }, function (response) {
      var error = chrome.runtime.lastError;
      if (error) {
        try { port.postMessage({ type: "commandError", requestId: command.requestId, error: error.message }); } catch (e) { /* ignore */ }
        return;
      }
      if (response && response.ok === false) {
        try { port.postMessage({ type: "commandError", requestId: command.requestId, error: response.error || "Command failed" }); } catch (e) { /* ignore */ }
      }
    });
  } catch (error) {
    try { port.postMessage({ type: "commandError", requestId: command.requestId, error: String(error && error.message || error) }); } catch (e) { /* ignore */ }
  }
}

function handlePanelMessage(port, message) {
  if (!message || typeof message !== "object") return;
  (loadPromise || Promise.resolve()).then(function () {
    handlePanelMessageReady(port, message);
  }).catch(function () { /* restore failure must not block the panel */ });
}

function handlePanelMessageReady(port, message) {
  if (message.type === "cm:hello") {
    if (typeof message.inspectedTabId === "number") port.__inspectedTabId = message.inspectedTabId;
    refreshTabs();
    if (typeof port.__inspectedTabId === "number") {
      var inspectedTab = port.__inspectedTabId;
      /*
       * A failed frame query (for example the tab closed between hello and
       * hydration) must not leave the panel stuck on its initial blank state.
       */
      hydrateFrames(inspectedTab).then(function () {
        sendSnapshot(port);
      }, function () {
        sendSnapshot(port);
      }).then(function () {
        return injectExistingFrames(inspectedTab, true).catch(function () { /* protected frame */ });
      });
    } else {
      sendSnapshot(port);
    }
    return;
  }
  if (message.type === "cm:getSnapshot") {
    sendSnapshot(port);
    return;
  }
  if (message.type === "cm:requestFrames") {
    var tabId = typeof message.tabId === "number" ? message.tabId : port.__inspectedTabId;
    if (typeof tabId === "number") {
      hydrateFrames(tabId).then(function () { sendSnapshot(port); }, function () { sendSnapshot(port); });
    }
    return;
  }
  if (message.type === "cm:reinject") {
    var targetTab = typeof message.tabId === "number" ? message.tabId : port.__inspectedTabId;
    if (typeof targetTab === "number") {
      injectionInFlight.delete(targetTab);
      hydrateFrames(targetTab).then(function () {
        return injectExistingFrames(targetTab, true);
      }).then(function (did) {
        try { port.postMessage({ type: "toast", text: did ? "Re-injection requested" : "Frames already connected" }); } catch (error) { /* ignore */ }
      }).catch(function () {
        try { port.postMessage({ type: "toast", text: "Re-injection failed" }); } catch (error) { /* ignore */ }
      });
    }
    return;
  }
  if (message.type === "cm:clear") {
    var clearTab = typeof message.tabId === "number" ? message.tabId : inspectedTabId(port);
    if (clearTab === null) {
      events = [];
      storedBytes = 0;
      broadcast({ type: "cleared" });
    } else {
      events = events.filter(function (event) { return event.tabId !== clearTab; });
      storedBytes = events.reduce(function (sum, event) { return sum + eventBytes(event); }, 0);
      broadcast({ type: "cleared", tabId: clearTab });
    }
    schedulePersist();
    persistState();
    return;
  }
  if (message.type === "cm:pause") {
    var pauseTab = typeof message.tabId === "number" ? message.tabId : inspectedTabId(port);
    var pauseValue = message.paused === true;
    pauseTouched = true;
    if (pauseTab === null) {
      pausedAll = pauseValue;
    } else if (pauseValue) {
      pausedTabs.add(pauseTab);
    } else {
      pausedTabs.delete(pauseTab);
      pausedAll = false;
    }
    schedulePersist();
    persistState();
    broadcast({ type: "paused", paused: isPaused(pauseTab), tabId: pauseTab });
    return;
  }
  if (message.type === "cm:command") {
    sendCommand(port, message);
    return;
  }
  if (message.type === "cm:getTab") {
    if (typeof message.tabId === "number") {
      try {
        chrome.tabs.get(message.tabId, function (tab) {
          if (!chrome.runtime.lastError && tab) {
            tabs.set(tab.id, safeTab(tab));
            try { port.postMessage({ type: "tab", tab: safeTab(tab) }); } catch (error) { /* ignore */ }
          }
        });
      } catch (error) { /* ignore */ }
    }
  }
}

chrome.runtime.onConnect.addListener(function (port) {
  if (!port || port.name !== "cm-panel") return;
  if (port.sender && port.sender.id && port.sender.id !== chrome.runtime.id) return;
  panels.add(port);
  port.onMessage.addListener(function (message) { handlePanelMessage(port, message); });
  port.onDisconnect.addListener(function () { panels.delete(port); });
  /* Wait for cm:hello so the first snapshot is scoped to the inspected tab. */
  refreshTabs();
});

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.cm !== 1 || message.kind !== "cm:agent") return;
  if (!sender || sender.id !== chrome.runtime.id) return;
  handleAgentRecord(message.payload, sender);
  sendResponse({ ok: true });
});

chrome.webNavigation.onCommitted.addListener(function (detail) {
  var frame = applyDocumentChange(detail);
  if (frame) broadcast({ type: "frame", frame: frame });
  if (detail.frameId === 0) {
    refreshTabs();
    hydrateFrames(detail.tabId);
  }
});

chrome.webNavigation.onHistoryStateUpdated.addListener(function (detail) {
  /*
   * pushState/replaceState keeps the same document and the same live agent.
   * Treating it as a navigation used to mark the frame disconnected and drop
   * its path until the agent re-announced itself, which made replays fail.
   */
  var frame = applyDocumentChange(detail);
  if (frame) broadcast({ type: "frame", frame: frame });
  if (detail.frameId === 0) {
    refreshTabs();
    rebuildPathsFromParents(detail.tabId);
    broadcast({ type: "frames", frames: getFrameList(detail.tabId), tabId: detail.tabId });
  }
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(function (detail) {
  broadcast({ type: "navigationTarget", detail: detail });
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  if (tab) tabs.set(tabId, safeTab(tab));
  if (changeInfo && (changeInfo.url || changeInfo.title || changeInfo.status)) {
    broadcast({ type: "tab", tab: safeTab(tab) });
  }
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  tabs.delete(tabId);
  pausedTabs.delete(tabId);
  var removed = [];
  frames.forEach(function (frame, key) { if (frame.tabId === tabId) removed.push(key); });
  removed.forEach(function (key) { frames.delete(key); });
  /*
   * Tab ids are reused. Keeping a closed tab's events would show them in a
   * later panel for the new tab that gets the same id.
   */
  events = events.filter(function (event) { return event.tabId !== tabId; });
  storedBytes = events.reduce(function (sum, event) { return sum + eventBytes(event); }, 0);
  schedulePersist();
  broadcast({ type: "tabs", tabs: Array.from(tabs.values()) });
});

chrome.tabs.onActivated.addListener(function (activeInfo) {
  try {
    chrome.tabs.get(activeInfo.tabId, function (tab) {
      if (!chrome.runtime.lastError && tab) {
        tabs.set(tab.id, safeTab(tab));
        broadcast({ type: "tab", tab: safeTab(tab) });
      }
    });
  } catch (error) { /* ignore */ }
});

/* -------------------------- panel entry point -------------------------- */

function panelUrl(tabId, mode) {
  return chrome.runtime.getURL("panel.html?mode=" + mode + "&tabId=" + tabId);
}

function focusPanelFor(tabId) {
  var base = chrome.runtime.getURL("panel.html");
  return chrome.tabs.query({}).then(function (list) {
    var match = (list || []).find(function (tab) {
      if (!tab.url || tab.url.indexOf(base) !== 0) return false;
      try {
        return new URL(tab.url).searchParams.get("tabId") === String(tabId);
      } catch (error) { return false; }
    });
    if (!match) return false;
    return chrome.windows.update(match.windowId, { focused: true }).then(function () {
      return chrome.tabs.update(match.id, { active: true });
    }).then(function () { return true; });
  }).catch(function () { return false; });
}

function openPanelWindow(tab) {
  var bounds = { width: 720, height: 800, left: 0, top: 0 };
  return chrome.windows.get(tab.windowId).then(function (win) {
    if (!win) return;
    bounds.width = Math.max(480, Math.round((win.width || 1200) / 2));
    bounds.height = win.height || 800;
    bounds.left = Math.round((win.left || 0) + (win.width || 1200) - bounds.width);
    bounds.top = win.top || 0;
  }).catch(function () { /* use defaults */ }).then(function () {
    return chrome.windows.create({
      url: panelUrl(tab.id, "window"),
      type: "popup",
      width: bounds.width,
      height: bounds.height,
      left: bounds.left,
      top: bounds.top,
      focused: true
    });
  });
}

function openPanelBeside(tab) {
  if (typeof chrome.tabs.createSplit !== "function") return openPanelWindow(tab);
  return chrome.tabs.create({
    url: panelUrl(tab.id, "split"),
    windowId: tab.windowId,
    splitWithTabId: tab.id,
    active: true,
    pinned: tab.pinned === true
  }).then(function (created) {
    if (created && created.splitViewId === -1) {
      return Promise.resolve(chrome.tabs.remove(created.id)).catch(function () {}).then(function () {
        return openPanelWindow(tab);
      });
    }
    return created;
  }).catch(function () {
    return openPanelWindow(tab);
  });
}

function openPanelForTab(tab) {
  if (!tab || typeof tab.id !== "number") return;
  var ownPrefix = chrome.runtime.getURL("");
  if (tab.url && tab.url.indexOf(ownPrefix) === 0) return;
  focusPanelFor(tab.id).then(function (focused) {
    if (!focused) openPanelBeside(tab);
  });
}

if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(function (tab) { openPanelForTab(tab); });
}

chrome.runtime.onInstalled.addListener(function () {
  refreshTabs();
});

loadPromise = restoreState();
refreshTabs();