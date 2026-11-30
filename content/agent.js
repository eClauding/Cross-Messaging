/*
 * Cross Messaging - MAIN world agent
 *
 * Runs at document_start in every frame before any page script. It wraps the
 * browser messaging primitives, snapshots traffic, forwards it to the isolated
 * bridge through a private MessagePort, and executes replay/respond commands.
 *
 * This file is deliberately dependency-free and classic-script compatible.
 */
(function () {
  "use strict";

  var VERSION = "1.0.0";
  var AGENT_KEY = "__CROSS_MESSAGING_AGENT__";
  var MAX_DEPTH = 12;
  var MAX_KEYS = 1000;
  var MAX_NODES = 6000;
  var MAX_STRING = 200000;
  var MAX_TOTAL = 1200000;
  var MAX_CACHE = 2500;
  var MAX_LISTENERS = 600;
  var HANDSHAKE_INTERVAL = 20;
  var HANDSHAKE_MAX_DELAY = 2000;
  var HELLO_KEY = "__cross_messaging_hello__";
  var CONFIG_KEY = "__cross_messaging_config__";

  if (window[AGENT_KEY] && typeof window[AGENT_KEY].destroy === "function") {
    try { window[AGENT_KEY].destroy(); } catch (error) { /* ignore */ }
  }

  var state = {
    active: true,
    version: VERSION,
    nonce: randomId(),
    port: null,
    ready: false,
    queue: [],
    frame: null,
    framePath: [],
    eventCache: new Map(),
    portInfo: new WeakMap(),
    portById: new Map(),
    workerInfo: new WeakMap(),
    workerById: new Map(),
    channelInfo: new WeakMap(),
    channelById: new Map(),
    popups: new Map(),
    listeners: new Map(),
    listenerRecords: new WeakMap(),
    listenerSeq: 0,
    patches: [],
    cleanups: [],
    timers: [],
    internalFns: new WeakSet(),
    commandContext: null,
    swWorker: null,
    original: {},
    startedAt: Date.now()
  };

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function randomId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
      }
    } catch (error) { /* ignore */ }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      var v = c === "x" ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  function clip(text, max) {
    text = String(text == null ? "" : text);
    return text.length > max ? text.slice(0, max) + "..." : text;
  }

  function safe(fn, fallback) {
    try { return fn(); } catch (error) { return fallback; }
  }

  function tagOf(value) {
    return safe(function () {
      return Object.prototype.toString.call(value).slice(8, -1);
    }, "Unknown");
  }

  function isWindow(value) {
    if (!value) return false;
    try {
      return value === value.window && value.document !== undefined;
    } catch (error) {
      return false;
    }
  }

  function safeHref(win) {
    return safe(function () {
      var href = win.location.href;
      return href ? String(href) : "about:blank";
    }, null);
  }

  function safeOrigin(win) {
    return safe(function () {
      var origin = win.location.origin;
      return origin ? String(origin) : "null";
    }, "null");
  }

  function currentHref() {
    return safeHref(window) || "about:blank";
  }

  function currentOrigin() {
    return safeOrigin(window) || "null";
  }

  function trimMap(map, limit) {
    while (map.size > limit) {
      var first = map.keys().next();
      if (first.done) break;
      map.delete(first.value);
    }
  }

  function base64FromBytes(bytes) {
    var binary = "";
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function bytesFromBase64(text) {
    var binary = atob(String(text || "").replace(/\s+/g, ""));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function copyFnMeta(source, target) {
    safe(function () {
      Object.defineProperty(target, "name", { value: source.name, configurable: true });
    });
    safe(function () {
      Object.defineProperty(target, "length", { value: source.length, configurable: true });
    });
    return target;
  }

  function findDescriptor(object, prop) {
    var cursor = object;
    while (cursor) {
      var descriptor = safe(function () { return Object.getOwnPropertyDescriptor(cursor, prop); }, null);
      if (descriptor) return descriptor;
      cursor = safe(function () { return Object.getPrototypeOf(cursor); }, null);
    }
    return null;
  }

  function applyPatch(target, prop, descriptor) {
    var previous = safe(function () { return Object.getOwnPropertyDescriptor(target, prop); }, undefined);
    state.patches.push({ target: target, prop: prop, previous: previous });
    try {
      Object.defineProperty(target, prop, descriptor);
      return true;
    } catch (error) {
      return false;
    }
  }

  function replaceMethod(proto, name, factory) {
    var descriptor = findDescriptor(proto, name);
    if (!descriptor || typeof descriptor.value !== "function") return null;
    var original = descriptor.value;
    var wrapped = copyFnMeta(original, factory(original));
    var next = {};
    Object.keys(descriptor).forEach(function (key) { next[key] = descriptor[key]; });
    next.value = wrapped;
    if (!applyPatch(proto, name, next)) return null;
    return { original: original, wrapped: wrapped };
  }

  function wrapConstructor(globalName, Constructor, onInstance) {
    if (typeof Constructor !== "function") return null;
    var Wrapped = function () {
      var target = new.target || Constructor;
      var instance = Reflect.construct(Constructor, arguments, target);
      try { onInstance(instance, arguments); } catch (error) { /* never break construction */ }
      return instance;
    };
    copyFnMeta(Constructor, Wrapped);
    Wrapped.prototype = Constructor.prototype;
    Object.getOwnPropertyNames(Constructor).forEach(function (key) {
      if (key === "prototype" || key === "length" || key === "name" || key === "arguments" || key === "caller") return;
      try {
        Object.defineProperty(Wrapped, key, Object.getOwnPropertyDescriptor(Constructor, key));
      } catch (error) { /* ignore */ }
    });
    var descriptor = findDescriptor(window, globalName);
    var next = descriptor ? {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      writable: descriptor.writable,
      value: Wrapped
    } : { configurable: true, enumerable: false, writable: true, value: Wrapped };
    if (!applyPatch(window, globalName, next)) return null;
    return Wrapped;
  }

  function setEventSourceDescriptor(descriptor, getter, setter) {
    if (!descriptor) return null;
    return {
      configurable: descriptor.configurable !== false,
      enumerable: descriptor.enumerable === true,
      get: getter,
      set: setter
    };
  }

  /* ------------------------------------------------------------------ */
  /* Data snapshot                                                       */
  /* ------------------------------------------------------------------ */

  function classify(value) {
    if (value === null) return "null";
    var type = typeof value;
    if (type !== "object") return type;
    if (Array.isArray(value)) return "array";
    if (value && typeof value.__cmType === "string") return value.__cmType;
    var tag = tagOf(value);
    if (tag === "Object") return "object";
    return tag.toLowerCase();
  }

  function captureData(root) {
    var seen = new WeakMap();
    var nodes = 0;
    var truncated = false;

    function walk(value, depth, path) {
      nodes++;
      if (nodes > MAX_NODES) {
        truncated = true;
        return { __cmType: "Truncated", reason: "node limit" };
      }
      if (value === null) return null;
      var type = typeof value;
      if (type === "string") {
        if (value.length > MAX_STRING) {
          truncated = true;
          return value.slice(0, MAX_STRING) + "...[truncated]";
        }
        return value;
      }
      if (type === "number") return Number.isFinite(value) ? value : String(value);
      if (type === "boolean") return value;
      if (type === "undefined") return { __cmType: "Undefined" };
      if (type === "bigint") return { __cmType: "BigInt", value: value.toString() };
      if (type === "symbol") return { __cmType: "Symbol", value: String(value) };
      if (type === "function") return { __cmType: "Function", value: clip(safe(function () { return String(value); }, "[function]"), 2000) };
      if (isWindow(value)) {
        return {
          __cmType: "Window",
          href: safeHref(value),
          origin: safeOrigin(value),
          closed: safe(function () { return value.closed === true; }, false)
        };
      }
      if (depth > MAX_DEPTH) {
        truncated = true;
        return { __cmType: "Truncated", reason: "depth limit", path: path };
      }
      if (seen.has(value)) return { __cmType: "Circular", path: seen.get(value) };

      var tag = tagOf(value);
      if (tag === "Date") return { __cmType: "Date", value: safe(function () { return value.toISOString(); }, String(value)) };
      if (tag === "RegExp") return { __cmType: "RegExp", source: String(value.source), flags: String(value.flags) };
      if (tag === "ArrayBuffer" || tag === "SharedArrayBuffer") {
        var bufferBytes = new Uint8Array(value);
        var bufferSlice = bufferBytes.slice(0, Math.min(bufferBytes.length, 65536));
        return {
          __cmType: tag,
          byteLength: bufferBytes.length,
          truncated: bufferBytes.length > bufferSlice.length,
          base64: base64FromBytes(bufferSlice)
        };
      }
      if (ArrayBuffer.isView(value)) {
        var viewTag = tagOf(value);
        var viewBytes = new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength || 0);
        var viewSlice = viewBytes.slice(0, Math.min(viewBytes.length, 65536));
        return {
          __cmType: viewTag,
          byteLength: viewBytes.length,
          truncated: viewBytes.length > viewSlice.length,
          base64: base64FromBytes(viewSlice)
        };
      }
      if (tag === "Blob" || tag === "File") {
        return {
          __cmType: tag,
          size: value.size,
          type: value.type,
          name: value.name || null,
          lastModified: value.lastModified || null
        };
      }
      if (tag === "Error" || value instanceof Error) {
        return {
          __cmType: "Error",
          name: safe(function () { return value.name; }, "Error"),
          message: safe(function () { return value.message; }, ""),
          stack: clip(safe(function () { return value.stack || ""; }, ""), 8000)
        };
      }
      if (tag === "Map") {
        seen.set(value, path);
        var entries = [];
        var index = 0;
        try {
          value.forEach(function (entryValue, entryKey) {
            if (index++ < MAX_KEYS) {
              entries.push([
                walk(entryKey, depth + 1, path + "<key>"),
                walk(entryValue, depth + 1, path + "<value>")
              ]);
            } else {
              truncated = true;
            }
          });
        } catch (error) {
          return { __cmType: "Map", error: String(error) };
        }
        return { __cmType: "Map", entries: entries };
      }
      if (tag === "Set") {
        seen.set(value, path);
        var values = [];
        var setIndex = 0;
        try {
          value.forEach(function (entryValue) {
            if (setIndex++ < MAX_KEYS) values.push(walk(entryValue, depth + 1, path + "<value>"));
            else truncated = true;
          });
        } catch (error) {
          return { __cmType: "Set", error: String(error) };
        }
        return { __cmType: "Set", values: values };
      }
      if (tag === "Promise") return { __cmType: "Promise" };
      if (tag === "URL") {
        return { __cmType: "URL", href: safe(function () { return value.href; }, String(value)) };
      }
      if (tag === "MessagePort") {
        var portInfo = ensurePortInfo(value);
        return { __cmType: "MessagePort", id: portInfo.id, channelId: portInfo.channelId || null };
      }
      if (tag === "ReadableStream" || tag === "WritableStream" || tag === "TransformStream") {
        return { __cmType: tag };
      }
      if (tag === "Node" || (typeof Node !== "undefined" && value instanceof Node)) {
        return {
          __cmType: "Node",
          nodeName: safe(function () { return value.nodeName; }, null),
          id: safe(function () { return value.id || null; }, null),
          className: safe(function () { return typeof value.className === "string" ? value.className : null; }, null)
        };
      }

      if (Array.isArray(value)) {
        seen.set(value, path);
        var array = [];
        var length = Math.min(value.length, MAX_KEYS);
        for (var i = 0; i < length; i++) {
          try { array.push(walk(value[i], depth + 1, path + "[" + i + "]")); }
          catch (error) { array.push({ __cmType: "Unreadable", error: String(error) }); }
        }
        if (value.length > length) {
          truncated = true;
          array.push({ __cmType: "Truncated", reason: "array length", length: value.length });
        }
        return array;
      }

      seen.set(value, path);
      /*
       * A null prototype keeps a page-provided own "__proto__" property from
       * mutating the snapshot object while it is being built.
       */
      var output = Object.create(null);
      var keys = [];
      try { keys = Object.getOwnPropertyNames(value); }
      catch (error) { return { __cmType: "Unreadable", error: String(error) }; }
      if (keys.length > MAX_KEYS) {
        truncated = true;
        keys = keys.slice(0, MAX_KEYS);
      }
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        try {
          output[key] = walk(value[key], depth + 1, path + "." + key);
        } catch (error) {
          output[key] = { __cmType: "Unreadable", error: String(error) };
        }
      }
      return output;
    }

    var value;
    try { value = walk(root, 0, "$"); }
    catch (error) {
      value = { __cmType: "Unserializable", error: String(error) };
      truncated = true;
    }

    var json = "";
    try { json = JSON.stringify(value); }
    catch (error) {
      value = { __cmType: "Unserializable", error: String(error) };
      json = JSON.stringify(value);
      truncated = true;
    }
    if (json.length > MAX_TOTAL) {
      truncated = true;
      value = {
        __cmType: "Truncated",
        reason: "size limit",
        preview: json.slice(0, MAX_TOTAL)
      };
      json = JSON.stringify(value);
    }

    return {
      value: value,
      kind: classify(value),
      size: json.length,
      truncated: truncated,
      preview: makePreview(value)
    };
  }

  function makePreview(value) {
    if (value === null) return "null";
    if (typeof value === "string") {
      return clip(value.replace(/\s+/g, " ").trim(), 220);
    }
    if (typeof value !== "object") return String(value);
    if (Array.isArray(value)) {
      return clip(safe(function () { return JSON.stringify(value); }, "[array]"), 220);
    }
    if (value.__cmType) {
      return "[" + value.__cmType + "] " + clip(safe(function () { return JSON.stringify(value); }, ""), 180);
    }
    return clip(safe(function () { return JSON.stringify(value); }, "[object]"), 220);
  }

  function editableText(snapshot) {
    var value = snapshot.value;
    if (snapshot.kind === "string") return value;
    if (snapshot.kind === "undefined") return "";
    if (snapshot.kind === "number" || snapshot.kind === "boolean" || snapshot.kind === "null") {
      return String(value);
    }
    if (value && value.__cmType === "ArrayBuffer" || value && value.__cmType === "Uint8Array" || value && /Array$/.test(value && value.__cmType || "")) {
      return value.base64 || "";
    }
    /*
     * Snapshot objects use Object.create(null) so a page-owned "__proto__"
     * key cannot mutate a prototype. Such objects have no toString/valueOf,
     * and evaluating String(value) as an eager fallback throws before safe()
     * can run; that aborts the whole capture listener.
     */
    return safe(function () { return JSON.stringify(value, null, 2); }, "[object]");
  }

  function cloneForReplay(value, snapshot) {
    if (snapshot && snapshot.size > 500000) return { ok: false, reason: "too large" };
    try {
      if (typeof structuredClone === "function") return { ok: true, value: structuredClone(value) };
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
    return { ok: false, reason: "structuredClone unavailable" };
  }

  /* ------------------------------------------------------------------ */
  /* Frame / window description                                          */
  /* ------------------------------------------------------------------ */

  function computeFramePath() {
    var path = [];
    var cursor = window;
    var guard = 0;
    while (cursor && cursor.parent && cursor.parent !== cursor && guard++ < 64) {
      var parent = cursor.parent;
      var index = -1;
      try {
        for (var i = 0; i < parent.frames.length; i++) {
          if (parent.frames[i] === cursor) { index = i; break; }
        }
      } catch (error) { /* cross-origin access should still expose frames */ }
      if (index < 0) break;
      path.unshift(index);
      cursor = parent;
    }
    return path;
  }

  function findFramePath(target) {
    if (!target) return null;
    if (target === window) return state.framePath.slice();
    if (target === window.parent) {
      return state.framePath.length ? state.framePath.slice(0, -1) : [];
    }
    if (target === window.top) return [];
    if (target === window.opener) return null;
    var limit = 64;
    function visit(win, path, depth) {
      if (limit-- <= 0 || depth > 32) return null;
      var length = safe(function () { return win.frames.length; }, 0);
      for (var i = 0; i < length; i++) {
        var child = safe(function () { return win.frames[i]; }, null);
        if (!child) continue;
        if (child === target) return path.concat([i]);
        var nested = visit(child, path.concat([i]), depth + 1);
        if (nested) return nested;
      }
      return null;
    }
    return safe(function () { return visit(window.top, [], 0); }, null);
  }

  function popupInfo(target) {
    var result = null;
    state.popups.forEach(function (info, win) {
      if (!result && win === target) result = info;
    });
    return result;
  }

  function callerDetails() {
    var stack = safe(function () { return new Error("cm-caller").stack || ""; }, "");
    var lines = stack.split("\n");
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i].trim();
      var match = line.match(/\((.*?):(\d+):(\d+)\)$/) || line.match(/at (.*?):(\d+):(\d+)$/);
      if (!match) continue;
      var url = match[1];
      if (!url || url.indexOf("chrome-extension://") === 0) continue;
      if (url.indexOf("eval at ") === 0) continue;
      if (url.indexOf("native") === 0) continue;
      return {
        href: url,
        line: Number(match[2]),
        column: Number(match[3]),
        origin: safe(function () { return new URL(url).origin; }, "null")
      };
    }
    return null;
  }

  /*
   * Capture the JavaScript call stack that led to an intercepted send. The
   * stack is parsed into frames so the panel can render it without guessing
   * at Chrome's formatting, and frames that belong to the injected agent are
   * dropped: the caller is the first page frame after those.
   */
  function captureStack(limit) {
    if (!state.active) return [];
    var stack = safe(function () { return new Error("cm-stack").stack || ""; }, "");
    var lines = stack.split("\n");
    var frames = [];
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf("content/agent.js") !== -1) continue;
      var match = line.match(/\((.*?):(\d+):(\d+)\)$/) || line.match(/at (.*?):(\d+):(\d+)$/);
      if (!match) continue;
      var url = match[1];
      if (!url || url.indexOf("chrome-extension://") === 0) continue;
      if (url.indexOf("native") === 0 || url.indexOf("eval at ") === 0) continue;
      var nameMatch = line.match(/^at\s+(.*?)\s+\(/);
      frames.push({
        fn: nameMatch ? nameMatch[1] : "",
        url: url,
        line: Number(match[2]),
        column: Number(match[3])
      });
      if (frames.length >= (limit || 25)) break;
    }
    return frames;
  }

  function normalizeHref(href) {
    return String(href || "").replace(/#.*$/, "");
  }

  function matchesHref(win, href) {
    if (!win || !href) return false;
    var current = safeHref(win);
    return !!current && normalizeHref(current) === normalizeHref(href);
  }

  function scriptLoadedBy(win, href) {
    var doc = safe(function () { return win && win.document; }, null);
    if (!doc) return false;
    var target = normalizeHref(href);
    var scripts = safe(function () { return doc.scripts || []; }, []);
    for (var i = 0; i < scripts.length; i++) {
      var src = safe(function () { return scripts[i].src || ""; }, "");
      if (src && normalizeHref(src) === target) return true;
    }
    var entries = safe(function () {
      return (win.performance && win.performance.getEntriesByType("resource")) || [];
    }, []);
    for (var j = 0; j < entries.length; j++) {
      if (entries[j] && normalizeHref(entries[j].name || "") === target) return true;
    }
    return false;
  }

  function domFrameHint(win) {
    if (!win) return null;
    var topDoc = safe(function () { return window.top.document; }, null);
    if (!topDoc) return null;
    var found = null;
    var queue = [topDoc];
    var guard = 0;
    while (queue.length && guard++ < 128 && !found) {
      var doc = queue.shift();
      var nodes = safe(function () { return doc.querySelectorAll("iframe,frame"); }, []);
      for (var i = 0; i < nodes.length; i++) {
        var frame = nodes[i];
        var child = safe(function () { return frame.contentWindow; }, null);
        if (child === win) {
          found = safe(function () { return frame.src || frame.getAttribute("src") || null; }, null);
          break;
        }
        if (child) {
          var childDoc = safe(function () { return child.document; }, null);
          if (childDoc) queue.push(childDoc);
        }
      }
    }
    return found;
  }

  function windowHref(win) {
    var href = safeHref(win);
    if (href) return href;
    var hint = domFrameHint(win);
    if (!hint) return null;
    return safe(function () { return new URL(hint, currentHref()).href; }, hint);
  }

  function candidateWindows() {
    var list = [];
    function add(win) {
      if (win && list.indexOf(win) < 0 && list.length < 256) list.push(win);
    }
    add(window);
    var guard = 0;
    var cursor = safe(function () { return window.parent; }, null);
    while (cursor && cursor !== window && guard++ < 64) {
      add(cursor);
      if (cursor === window.top) break;
      cursor = safe(function () { return cursor.parent; }, null);
    }
    add(safe(function () { return window.top; }, null));
    add(safe(function () { return window.opener; }, null));
    state.popups.forEach(function (info, win) { add(win); });
    var queue = [];
    var seen = [];
    var top = safe(function () { return window.top; }, null);
    if (top) queue.push(top);
    while (queue.length && guard++ < 512) {
      var current = queue.shift();
      if (!current || seen.indexOf(current) >= 0) continue;
      seen.push(current);
      add(current);
      var length = safe(function () { return current.frames.length; }, 0);
      for (var i = 0; i < length; i++) {
        var child = safe(function () { return current.frames[i]; }, null);
        if (child) queue.push(child);
      }
    }
    return list;
  }

  function callerWindow(caller) {
    if (!caller || !caller.href) return null;
    var candidates = candidateWindows();
    var i;
    for (i = 0; i < candidates.length; i++) {
      if (matchesHref(candidates[i], caller.href)) return candidates[i];
    }
    for (i = 0; i < candidates.length; i++) {
      if (scriptLoadedBy(candidates[i], caller.href)) return candidates[i];
    }
    var origin = caller.origin || safe(function () { return new URL(caller.href).origin; }, null);
    if (!origin || origin === "null") return null;
    for (i = 0; i < candidates.length; i++) {
      if (safeOrigin(candidates[i]) === origin) return candidates[i];
    }
    var hinted = null;
    for (i = 0; i < candidates.length; i++) {
      var hint = domFrameHint(candidates[i]);
      if (hint && safe(function () { return new URL(hint, currentHref()).origin; }, null) === origin) {
        if (hinted && hinted !== candidates[i]) return null;
        hinted = candidates[i];
      }
    }
    return hinted;
  }

  function callerDescriptor(caller, sourceWindow) {
    if (!caller || !caller.href) return selfDescriptor();
    if (sourceWindow === window) return selfDescriptor();
    if (sourceWindow) {
      var href = windowHref(sourceWindow) || caller.href;
      return {
        kind: "caller",
        path: findFramePath(sourceWindow),
        href: href,
        origin: safeOrigin(sourceWindow) || caller.origin,
        name: safe(function () { return sourceWindow.name || null; }, null),
        line: caller.line,
        column: caller.column
      };
    }
    return {
      kind: "caller",
      path: null,
      href: caller.href,
      origin: caller.origin,
      name: null,
      line: caller.line,
      column: caller.column
    };
  }

  function describeWindow(target) {
    if (!target) return null;
    var popup = popupInfo(target);
    if (target === window) {
      return {
        kind: "self",
        path: state.framePath.slice(),
        href: currentHref(),
        origin: currentOrigin(),
        name: safe(function () { return window.name || null; }, null)
      };
    }
    var relation = null;
    if (target === window.parent) relation = "parent";
    else if (target === window.top) relation = "top";
    else if (target === window.opener) relation = "opener";
    var path = findFramePath(target);
    var href = windowHref(target);
    return {
      kind: "window",
      relation: popup ? "popup" : relation,
      path: path,
      href: href,
      origin: safeOrigin(target) || (href ? safe(function () { return new URL(href).origin; }, null) : null),
      name: safe(function () { return target.name || null; }, null),
      popupId: popup ? popup.id : null
    };
  }

  function selfDescriptor() {
    return {
      kind: "self",
      path: state.framePath.slice(),
      href: currentHref(),
      origin: currentOrigin(),
      name: safe(function () { return window.name || null; }, null)
    };
  }

  function buildFrameMeta() {
    /*
     * Recompute the live path on every record. Frame order can change after
     * the agent starts (an iframe inserted before an existing sibling), so a
     * path cached at document_start would attribute later messages to the
     * wrong frame and break source/target pairing in the panel.
     */
    state.framePath = safe(computeFramePath, state.framePath);
    return {
      path: state.framePath.slice(),
      href: currentHref(),
      origin: currentOrigin(),
      title: clip(safe(function () { return document.title; }, ""), 300),
      top: window.top === window,
      referrer: clip(safe(function () { return document.referrer; }, ""), 500),
      ancestorOrigins: safe(function () {
        var list = [];
        var origins = location.ancestorOrigins;
        if (origins) for (var i = 0; i < origins.length; i++) list.push(origins[i]);
        return list;
      }, []),
      userAgent: clip(navigator.userAgent, 300),
      url: currentHref()
    };
  }

  function samePath(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (var i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  }

  /*
   * Records must carry the frame's live position. If a sibling iframe is
   * inserted, reordered, or removed, a path captured at document_start points
   * at a different frame; the receiving panel would then attribute a message
   * to the wrong source/target. Comparing the live path is cheap, while a full
   * meta rebuild (title, ancestorOrigins, userAgent) only happens on change.
   */
  function recordFrame() {
    var path = safe(computeFramePath, state.framePath);
    if (!state.frame || !samePath(path, state.frame.path)) {
      state.framePath = path;
      state.frame = buildFrameMeta();
    }
    return state.frame;
  }

  function frameMetaForWindow(win, fallbackHref) {
    if (!win || win === window) return state.frame || buildFrameMeta();
    var path = findFramePath(win);
    if (!path) return state.frame || buildFrameMeta();
    var href = windowHref(win) || fallbackHref || "";
    var meta = buildFrameMeta();
    meta.path = path;
    meta.href = href;
    meta.url = href;
    meta.origin = safeOrigin(win) || safe(function () { return new URL(href).origin; }, "null");
    meta.title = clip(safe(function () { return win.document.title; }, ""), 300);
    meta.top = path.length === 0;
    return meta;
  }

  function describeTransfer(transfer) {
    if (!transfer) return [];
    var list = [];
    try {
      for (var i = 0; i < transfer.length; i++) {
        var item = transfer[i];
        var tag = tagOf(item);
        if (tag === "MessagePort") {
          var info = ensurePortInfo(item);
          list.push({ kind: "MessagePort", id: info.id, channelId: info.channelId || null });
        } else if (tag === "ArrayBuffer" || tag === "SharedArrayBuffer") {
          list.push({ kind: tag, byteLength: safe(function () { return item.byteLength; }, null) });
        } else if (ArrayBuffer.isView(item)) {
          list.push({ kind: tag, byteLength: safe(function () { return item.byteLength; }, null) });
        } else {
          list.push({ kind: tag });
        }
      }
    } catch (error) {
      list.push({ kind: "Unreadable", error: String(error) });
    }
    return list;
  }

  function describeEventPorts(ports) {
    var list = [];
    if (!ports) return list;
    for (var i = 0; i < ports.length; i++) {
      var info = ensurePortInfo(ports[i]);
      list.push({ id: info.id, channelId: info.channelId || null, index: i });
    }
    return list;
  }

  function transferFromPorts(ports) {
    var list = [];
    if (!ports) return list;
    for (var i = 0; i < ports.length; i++) {
      var info = ensurePortInfo(ports[i]);
      list.push({ kind: "MessagePort", id: info.id, channelId: info.channelId || null });
    }
    return list;
  }

  /* ------------------------------------------------------------------ */
  /* Messaging with the isolated bridge                                  */
  /* ------------------------------------------------------------------ */

  function emit(type, payload) {
    if (!state.active) return;
    var record = {
      cm: 1,
      version: VERSION,
      type: type,
      ts: Date.now(),
      frame: recordFrame()
    };
    if (payload) {
      Object.keys(payload).forEach(function (key) { record[key] = payload[key]; });
    }
    if (!state.ready || !state.port) {
      if (state.queue.length < 250) state.queue.push(record);
      return;
    }
    try {
      state.port.postMessage(record);
    } catch (error) {
      state.ready = false;
      if (state.queue.length < 250) state.queue.push(record);
    }
  }

  function flushQueue() {
    /*
     * Remove a record only after it was accepted. A closed port used to drop
     * every record after the first failure, losing captured traffic from the
     * same batch that a reconnected bridge could still receive.
     */
    while (state.queue.length) {
      try {
        state.port.postMessage(state.queue[0]);
        state.queue.shift();
      } catch (error) {
        state.ready = false;
        break;
      }
    }
  }

  function onBridgeMessage(event) {
    var command = event && event.data;
    if (!command || command.cm !== 2) return;
    executeCommand(command);
  }

  function startHandshake() {
    var hello = {};
    hello[HELLO_KEY] = state.nonce;
    var timer = null;
    var delay = HANDSHAKE_INTERVAL;
    var onConfig = function (event) {
      var data = event && event.data;
      if (!data || data[CONFIG_KEY] !== state.nonce) return;
      var port = event.ports && event.ports[0];
      if (!port) return;
      try { event.stopImmediatePropagation(); } catch (error) { /* ignore */ }
      window.removeEventListener("message", onConfig, true);
      state.port = port;
      try { port.__cmBridgePort = true; } catch (error) { /* ignore */ }
      state.ready = true;
      state.internalFns.add(onBridgeMessage);
      port.addEventListener("message", onBridgeMessage);
      /*
       * MessagePort only auto-starts when onmessage is assigned. This port uses
       * addEventListener, so without start() commands from the bridge sit in the
       * queue forever while outgoing records still work.
       */
      try { if (typeof port.start === "function") port.start(); } catch (error) { /* ignore */ }
      flushQueue();
      emit("frame", { meta: buildFrameMeta() });
      emit("listeners", { listeners: snapshotListeners() });
    };
    state.internalFns.add(onConfig);
    window.addEventListener("message", onConfig, true);
    state.cleanups.push(function () {
      try { window.removeEventListener("message", onConfig, true); } catch (error) { /* ignore */ }
    });
    /*
     * Back off instead of posting every 20 ms forever. If the bridge is
     * missing (for example after an extension reload or a protected frame),
     * the old loop burned CPU and allocated a message event 50 times a second
     * for the lifetime of the page.
     */
    var sendHello = function () {
      if (!state.active || state.ready) return;
      try { state.original.postMessage.call(window, hello, "*"); }
      catch (error) { /* ignore */ }
      delay = Math.min(HANDSHAKE_MAX_DELAY, Math.round(delay * 1.8));
      timer = setTimeout(sendHello, delay);
    };
    state.cleanups.push(function () {
      if (timer) clearTimeout(timer);
    });
    sendHello();
  }

  /* ------------------------------------------------------------------ */
  /* Listener recording                                                  */
  /* ------------------------------------------------------------------ */

  function targetInfo(target) {
    if (target === window) return { id: "window", type: "window", label: currentHref() };
    var port = state.portInfo.get(target);
    if (port) return { id: port.id, type: "port", label: "MessagePort" };
    var worker = state.workerInfo.get(target);
    if (worker) return { id: worker.id, type: worker.kind, label: worker.url };
    var channel = state.channelInfo.get(target);
    if (channel) return { id: channel.id, type: "broadcast", label: channel.name };
    if (typeof navigator !== "undefined" && navigator.serviceWorker === target) {
      return { id: "serviceWorker", type: "serviceWorker", label: "navigator.serviceWorker" };
    }
    return null;
  }

  function listenerSource(listener) {
    if (!listener) return "";
    if (typeof listener === "function") return clip(safe(function () { return String(listener); }, "[function]"), 6000);
    if (typeof listener === "object" && listener.handleEvent) {
      return "handleEvent " + clip(safe(function () { return String(listener.handleEvent); }, "[function]"), 6000);
    }
    return String(listener);
  }

  function addListenerRecord(target, type, listener, extra) {
    var info = targetInfo(target);
    if (!info || !listener) return;
    var id = "l" + (++state.listenerSeq) + "-" + randomId().slice(0, 8);
    var record = {
      id: id,
      targetId: info.id,
      targetType: info.type,
      targetLabel: info.label,
      type: type,
      source: listenerSource(listener),
      name: safe(function () { return listener.name || ""; }, ""),
      ts: Date.now()
    };
    if (extra) Object.keys(extra).forEach(function (key) { record[key] = extra[key]; });
    state.listeners.set(id, record);
    if (typeof listener === "function" || (listener && typeof listener === "object")) {
      var records = state.listenerRecords.get(listener);
      if (!records) {
        records = [];
        state.listenerRecords.set(listener, records);
      }
      records.push(record);
    }
    trimMap(state.listeners, MAX_LISTENERS);
    scheduleListeners();
  }

  function removeListenerRecord(target, type, listener) {
    var info = targetInfo(target);
    if (!info) return;
    if (listener) {
      var records = state.listenerRecords.get(listener);
      if (records) {
        records = records.filter(function (record) {
          var keep = record.targetId !== info.id || record.type !== type;
          if (!keep) state.listeners.delete(record.id);
          return keep;
        });
        state.listenerRecords.set(listener, records);
      }
    } else {
      state.listeners.forEach(function (record, id) {
        if (record.targetId === info.id && record.type === type) state.listeners.delete(id);
      });
    }
    scheduleListeners();
  }

  var listenerTimer = null;
  function scheduleListeners() {
    if (listenerTimer) return;
    /*
     * Keep one pending timer and remove its id once it fires. Pushing every
     * debounced timer into state.timers used to grow that array for the whole
     * document lifetime, even though only the latest timer matters.
     */
    var timerId = setTimeout(function () {
      var index = state.timers.indexOf(timerId);
      if (index !== -1) state.timers.splice(index, 1);
      listenerTimer = null;
      if (!state.active) return;
      emit("listeners", { listeners: snapshotListeners() });
    }, 250);
    listenerTimer = timerId;
    state.timers.push(timerId);
  }

  function snapshotListeners() {
    var list = [];
    state.listeners.forEach(function (record) { list.push(record); });
    list.sort(function (a, b) { return b.ts - a.ts; });
    return list.slice(0, MAX_LISTENERS);
  }

  /* ------------------------------------------------------------------ */
  /* Event target patches                                                */
  /* ------------------------------------------------------------------ */

  function patchEventTarget() {
    var added = replaceMethod(EventTarget.prototype, "addEventListener", function (original) {
      return function addEventListener(type, listener, options) {
        if (this && this.__cmBridgePort) return Reflect.apply(original, this, arguments);
        if (state.active && (type === "message" || type === "messageerror") && listener && !state.internalFns.has(listener)) {
          var target = this;
          addListenerRecord(target, type, listener);
          if (state.portInfo.has(target)) ensurePortHub(target);
          else if (state.workerInfo.has(target)) ensureWorkerHub(target);
          else if (state.channelInfo.has(target)) ensureChannelHub(target);
        }
        return Reflect.apply(original, this, arguments);
      };
    });
    if (!added) return;
    state.original.addEventListener = added.original;

    var removed = replaceMethod(EventTarget.prototype, "removeEventListener", function (original) {
      return function removeEventListener(type, listener, options) {
        if (state.active && (type === "message" || type === "messageerror") && listener && !state.internalFns.has(listener)) {
          removeListenerRecord(this, type, listener);
        }
        return Reflect.apply(original, this, arguments);
      };
    });
    if (removed) state.original.removeEventListener = removed.original;
  }

  function patchOnMessage(proto, kind, property) {
    var name = property || "onmessage";
    var owner = proto;
    var cursor = proto;
    var descriptor = null;
    while (cursor) {
      descriptor = safe(function () { return Object.getOwnPropertyDescriptor(cursor, name); }, null);
      if (descriptor) { owner = cursor; break; }
      cursor = safe(function () { return Object.getPrototypeOf(cursor); }, null);
    }
    if (!descriptor || typeof descriptor.set !== "function") return false;
    var getter = descriptor.get;
    var setter = descriptor.set;
    var patched = setEventSourceDescriptor(descriptor, function () {
      return getter ? getter.call(this) : undefined;
    }, function (listener) {
      if (this && this.__cmBridgePort) return setter.call(this, listener);
      if (state.active && listener) {
        addListenerRecord(this, name, listener);
        if (kind === "port" && state.portInfo.has(this)) ensurePortHub(this);
        if (kind === "worker" && state.workerInfo.has(this)) ensureWorkerHub(this);
        if (kind === "broadcast" && state.channelInfo.has(this)) ensureChannelHub(this);
      } else if (state.active && !listener) {
        removeListenerRecord(this, name, null);
      }
      return setter.call(this, listener);
    });
    return applyPatch(owner, name, patched);
  }

  /* ------------------------------------------------------------------ */
  /* Window message interception                                         */
  /* ------------------------------------------------------------------ */

  function currentCommandMeta() {
    var context = state.commandContext;
    if (!context) return {};
    return {
      replayOf: context.replayOf || null,
      replyTo: context.replyTo || null,
      action: context.action || "replay"
    };
  }

  function buildMessageRecord(direction, channel, options) {
    var snapshot = options.snapshot || captureData(options.data);
    var record = {
      id: randomId(),
      type: "message",
      channel: channel,
      direction: direction,
      ts: Date.now(),
      frame: options.frame || recordFrame(),
      data: snapshot.value,
      dataKind: snapshot.kind,
      preview: snapshot.preview,
      size: snapshot.size,
      truncated: snapshot.truncated,
      rawText: editableText(snapshot),
      targetOrigin: options.targetOrigin === undefined ? null : options.targetOrigin,
      target: options.target || null,
      source: options.source || null,
      ports: options.ports || [],
      transfer: options.transfer || [],
      status: options.status || "sent",
      error: options.error || null,
      replayOf: options.replayOf || null,
      replyTo: options.replyTo || null,
      via: options.via || channel,
      stack: Array.isArray(options.stack) ? options.stack : [],
      stackKind: options.stackKind || null,
      meta: options.meta || {}
    };
    return record;
  }

  function emitMessage(record, cacheExtra) {
    emit("message", { message: record });
    if (cacheExtra) {
      cacheExtra.ts = Date.now();
      state.eventCache.set(record.id, cacheExtra);
      trimMap(state.eventCache, MAX_CACHE);
    }
  }

  function windowMessageHub(event) {
    if (!state.active) return;
    var data = event && event.data;
    if (data && typeof data === "object" && (data[HELLO_KEY] === state.nonce || data[CONFIG_KEY] === state.nonce)) return;
    var stack = captureStack();
    var snapshot = captureData(data);
    var source = describeWindow(event.source) || { kind: "unknown", origin: event.origin || "null" };
    if (source) source.origin = event.origin || source.origin || "null";
    var record = buildMessageRecord("in", "window", {
      data: data,
      snapshot: snapshot,
      targetOrigin: null,
      target: selfDescriptor(),
      source: source,
      ports: describeEventPorts(event.ports),
      transfer: transferFromPorts(event.ports),
      status: "delivered",
      stack: stack,
      stackKind: "receiver",
      meta: {
        origin: event.origin || "null",
        lastEventId: event.lastEventId || "",
        isTrusted: event.isTrusted === true,
        sourceKind: event.source ? "window" : "none"
      }
    });
    record.origin = event.origin || "null";
    emitMessage(record, {
      sourceWindow: event.source || null,
      sourceOrigin: event.origin || "null",
      replayValue: cloneForReplay(data, snapshot),
      port: event.ports && event.ports[0] || null
    });
  }

  function windowMessageErrorHub(event) {
    if (!state.active) return;
    var stack = captureStack();
    var errorText = safe(function () { return event && event.error && (event.error.message || String(event.error)); }, "Message deserialization failed");
    var source = describeWindow(event.source) || { kind: "unknown", origin: event.origin || "null" };
    if (source) source.origin = event.origin || source.origin || "null";
    var record = buildMessageRecord("in", "window", {
      data: null,
      snapshot: captureData(null),
      targetOrigin: null,
      target: selfDescriptor(),
      source: source,
      ports: describeEventPorts(event.ports),
      transfer: transferFromPorts(event.ports),
      status: "error",
      error: errorText || "Message deserialization failed",
      stack: stack,
      stackKind: "receiver",
      meta: { origin: event.origin || "null", messageError: true, isTrusted: event.isTrusted === true }
    });
    record.origin = event.origin || "null";
    emitMessage(record, { sourceWindow: event.source || null, sourceOrigin: event.origin || "null" });
  }

  function sendWindowMessage(target, message, targetOrigin, transfer, meta) {
    if (!target) throw new Error("Target window is no longer available");
    var snapshot = captureData(message);
    var record = buildMessageRecord("out", "window", {
      data: message,
      snapshot: snapshot,
      targetOrigin: targetOrigin,
      target: describeWindow(target),
      source: selfDescriptor(),
      transfer: describeTransfer(transfer),
      status: "sent",
      replayOf: meta && meta.replayOf || null,
      replyTo: meta && meta.replyTo || null,
      stackKind: "panel",
      meta: { action: meta && meta.action || "send", targetHref: safeHref(target), command: true }
    });
    var args = [message, targetOrigin];
    if (transfer && transfer.length) args.push(transfer);
    try {
      Reflect.apply(state.original.postMessage, target, args);
    } catch (error) {
      record.status = "error";
      record.error = String(error);
      emitMessage(record, {
        targetWindow: target,
        targetOrigin: targetOrigin,
        replayValue: cloneForReplay(message, snapshot)
      });
      throw error;
    }
    emitMessage(record, {
      targetWindow: target,
      targetOrigin: targetOrigin,
      replayValue: cloneForReplay(message, snapshot)
    });
    return record;
  }

  /*
   * Outgoing window.postMessage calls are deliberately NOT wrapped here.
   * A wrapper installed on window executes in the target realm, so Chrome
   * reports event.source as the target instead of the calling frame (verified
   * in Chromium). That silently breaks reply-style page code which trusts
   * event.source. Incoming deliveries are captured with the real source, and
   * every frame has an agent, so each call is still represented once at the
   * receiving frame.
   */

  /* ------------------------------------------------------------------ */
  /* MessagePort interception                                            */
  /* ------------------------------------------------------------------ */

  function ensurePortInfo(port) {
    var existing = state.portInfo.get(port);
    if (existing) return existing;
    var info = {
      id: "port-" + randomId().slice(0, 8),
      kind: "port",
      channelId: null,
      peerId: null,
      closed: false,
      hub: null,
      port: port
    };
    state.portInfo.set(port, info);
    state.portById.set(info.id, info);
    trimMap(state.portById, 1500);
    return info;
  }

  function sharedWorkerForPort(info) {
    if (!info || !info.channelId) return null;
    var worker = state.workerById.get(info.channelId);
    return worker && worker.kind === "sharedWorker" ? worker : null;
  }

  function portRoute(info, direction) {
    var worker = sharedWorkerForPort(info);
    if (worker) {
      var descriptor = { kind: "sharedWorker", id: worker.id, href: worker.url };
      return {
        channel: "sharedWorker",
        target: direction === "in" ? selfDescriptor() : descriptor,
        source: direction === "in" ? descriptor : selfDescriptor(),
        meta: {
          workerId: worker.id,
          workerUrl: worker.url,
          workerKind: "sharedWorker",
          portId: info.id,
          channelId: info.channelId,
          peerPortId: info.peerId
        }
      };
    }
    return {
      channel: "port",
      target: { kind: "port", id: info.id, channelId: info.channelId, peerId: info.peerId },
      source: { kind: "port", id: info.peerId || null, channelId: info.channelId, peerId: info.id },
      meta: { portId: info.id, channelId: info.channelId, peerPortId: info.peerId }
    };
  }

  function ensurePortHub(port) {
    if (port && port.__cmBridgePort) return null;
    var info = state.portInfo.get(port);
    if (!info) info = ensurePortInfo(port);
    if (info.hub || info.closed) return info;
    var hub = function (event) {
      if (!state.active || info.closed) return;
      var snapshot = captureData(event.data);
      var route = portRoute(info, "in");
      var record = buildMessageRecord("in", route.channel, {
        data: event.data,
        snapshot: snapshot,
        targetOrigin: null,
        target: route.target,
        source: route.source,
        ports: describeEventPorts(event.ports),
        transfer: transferFromPorts(event.ports),
        status: "delivered",
        meta: route.meta
      });
      emitMessage(record, {
        port: port,
        replayValue: cloneForReplay(event.data, snapshot)
      });
    };
    var errorHub = function (event) {
      if (!state.active || info.closed) return;
      var errorText = safe(function () { return event && event.error && (event.error.message || String(event.error)); }, "MessagePort deserialization failed");
      var route = portRoute(info, "in");
      var record = buildMessageRecord("in", route.channel, {
        data: null,
        snapshot: captureData(null),
        targetOrigin: null,
        target: route.target,
        source: route.source,
        status: "error",
        error: errorText || "MessagePort deserialization failed",
        meta: Object.assign({}, route.meta, { messageError: true })
      });
      emitMessage(record, { port: port });
    };
    state.internalFns.add(hub);
    state.internalFns.add(errorHub);
    info.hub = hub;
    info.errorHub = errorHub;
    try {
      state.original.addEventListener.call(port, "message", hub);
      state.original.addEventListener.call(port, "messageerror", errorHub);
    } catch (error) { /* ignore */ }
    return info;
  }

  function patchMessagePort() {
    var channelCtor = window.MessageChannel;
    if (typeof channelCtor === "function") {
      wrapConstructor("MessageChannel", channelCtor, function (instance) {
        var channelId = "channel-" + randomId().slice(0, 8);
        var first = ensurePortInfo(instance.port1);
        var second = ensurePortInfo(instance.port2);
        first.channelId = channelId;
        second.channelId = channelId;
        first.peerId = second.id;
        second.peerId = first.id;
      });
    }

    var post = replaceMethod(MessagePort.prototype, "postMessage", function (original) {
      return function postMessage(message, transfer) {
        if (this === state.port || (this && this.__cmBridgePort)) return Reflect.apply(original, this, arguments);
        var info = ensurePortInfo(this);
        var snapshot = captureData(message);
        var stack = captureStack();
        var meta = currentCommandMeta();
        var route = portRoute(info, "out");
        var record = buildMessageRecord("out", route.channel, {
          data: message,
          snapshot: snapshot,
          targetOrigin: null,
          target: route.target,
          source: route.source,
          transfer: describeTransfer(transfer),
          status: info.closed ? "error" : "sent",
          error: info.closed ? "MessagePort is closed" : null,
          replayOf: meta.replayOf || null,
          replyTo: meta.replyTo || null,
          stack: stack,
          stackKind: "initiator",
          meta: Object.assign({}, route.meta, { action: meta.action || "call" })
        });
        var replayValue = cloneForReplay(message, snapshot);
        try {
          var result = Reflect.apply(original, this, arguments);
          emitMessage(record, { port: this, replayValue: replayValue });
          return result;
        } catch (error) {
          record.status = "error";
          record.error = String(error);
          emitMessage(record, { port: this, replayValue: replayValue });
          throw error;
        }
      };
    });
    if (post) state.original.portPostMessage = post.original;

    var start = replaceMethod(MessagePort.prototype, "start", function (original) {
      return function start() {
        ensurePortHub(this);
        return Reflect.apply(original, this, arguments);
      };
    });
    if (start) state.original.portStart = start.original;

    var close = replaceMethod(MessagePort.prototype, "close", function (original) {
      return function close() {
        var info = state.portInfo.get(this);
        if (info) {
          info.closed = true;
          if (info.hub) {
            try { state.original.removeEventListener.call(this, "message", info.hub); } catch (error) { /* ignore */ }
            info.hub = null;
          }
          if (info.errorHub) {
            try { state.original.removeEventListener.call(this, "messageerror", info.errorHub); } catch (error) { /* ignore */ }
            info.errorHub = null;
          }
        }
        return Reflect.apply(original, this, arguments);
      };
    });
    if (close) state.original.portClose = close.original;

    patchOnMessage(MessagePort.prototype, "port", "onmessage");
    patchOnMessage(MessagePort.prototype, "port", "onmessageerror");
  }

  /* ------------------------------------------------------------------ */
  /* BroadcastChannel interception                                       */
  /* ------------------------------------------------------------------ */

  function ensureChannelInfo(channel, name) {
    var info = state.channelInfo.get(channel);
    if (info) return info;
    info = {
      id: "bc-" + randomId().slice(0, 8),
      kind: "broadcast",
      name: String(name || safe(function () { return channel.name; }, "")),
      closed: false,
      hub: null,
      channel: channel
    };
    state.channelInfo.set(channel, info);
    state.channelById.set(info.id, info);
    trimMap(state.channelById, 500);
    return info;
  }

  function ensureChannelHub(channel) {
    var info = state.channelInfo.get(channel);
    if (!info) info = ensureChannelInfo(channel);
    if (info.hub || info.closed) return info;
    var hub = function (event) {
      if (!state.active || info.closed) return;
      var snapshot = captureData(event.data);
      var record = buildMessageRecord("in", "broadcast", {
        data: event.data,
        snapshot: snapshot,
        targetOrigin: null,
        target: { kind: "broadcast", id: info.id, name: info.name },
        source: { kind: "broadcast", id: null, name: info.name },
        ports: describeEventPorts(event.ports),
        transfer: transferFromPorts(event.ports),
        status: "delivered",
        meta: { channelId: info.id, channelName: info.name }
      });
      emitMessage(record, { channel: channel, replayValue: cloneForReplay(event.data, snapshot) });
    };
    var errorHub = function (event) {
      if (!state.active || info.closed) return;
      var errorText = safe(function () { return event && event.error && (event.error.message || String(event.error)); }, "BroadcastChannel deserialization failed");
      var record = buildMessageRecord("in", "broadcast", {
        data: null,
        snapshot: captureData(null),
        targetOrigin: null,
        target: { kind: "broadcast", id: info.id, name: info.name },
        source: { kind: "broadcast", id: null, name: info.name },
        status: "error",
        error: errorText || "BroadcastChannel deserialization failed",
        meta: { channelId: info.id, channelName: info.name, messageError: true }
      });
      emitMessage(record, { channel: channel });
    };
    state.internalFns.add(hub);
    state.internalFns.add(errorHub);
    info.hub = hub;
    info.errorHub = errorHub;
    try {
      state.original.addEventListener.call(channel, "message", hub);
      state.original.addEventListener.call(channel, "messageerror", errorHub);
    } catch (error) { /* ignore */ }
    return info;
  }

  function patchBroadcastChannel() {
    var Ctor = window.BroadcastChannel;
    if (typeof Ctor !== "function") return;
    wrapConstructor("BroadcastChannel", Ctor, function (instance, args) {
      ensureChannelInfo(instance, args[0]);
      ensureChannelHub(instance);
    });

    var post = replaceMethod(BroadcastChannel.prototype, "postMessage", function (original) {
      return function postMessage(message) {
        var info = ensureChannelInfo(this);
        var snapshot = captureData(message);
        var stack = captureStack();
        var meta = currentCommandMeta();
        var record = buildMessageRecord("out", "broadcast", {
          data: message,
          snapshot: snapshot,
          targetOrigin: null,
          target: { kind: "broadcast", id: info.id, name: info.name },
          source: selfDescriptor(),
          status: info.closed ? "error" : "sent",
          error: info.closed ? "BroadcastChannel is closed" : null,
          replayOf: meta.replayOf || null,
          replyTo: meta.replyTo || null,
          stack: stack,
          stackKind: "initiator",
          meta: { channelId: info.id, channelName: info.name, action: meta.action || "call" }
        });
        var replayValue = cloneForReplay(message, snapshot);
        try {
          var result = Reflect.apply(original, this, arguments);
          emitMessage(record, { channel: this, replayValue: replayValue });
          return result;
        } catch (error) {
          record.status = "error";
          record.error = String(error);
          emitMessage(record, { channel: this, replayValue: replayValue });
          throw error;
        }
      };
    });
    if (post) state.original.channelPostMessage = post.original;

    var close = replaceMethod(BroadcastChannel.prototype, "close", function (original) {
      return function close() {
        var info = state.channelInfo.get(this);
        if (info) {
          info.closed = true;
          if (info.hub) {
            try { state.original.removeEventListener.call(this, "message", info.hub); } catch (error) { /* ignore */ }
            info.hub = null;
          }
          if (info.errorHub) {
            try { state.original.removeEventListener.call(this, "messageerror", info.errorHub); } catch (error) { /* ignore */ }
            info.errorHub = null;
          }
        }
        return Reflect.apply(original, this, arguments);
      };
    });
    if (close) state.original.channelClose = close.original;

    patchOnMessage(BroadcastChannel.prototype, "broadcast", "onmessage");
    patchOnMessage(BroadcastChannel.prototype, "broadcast", "onmessageerror");
  }

  /* ------------------------------------------------------------------ */
  /* Worker interception (main-thread boundary)                          */
  /* ------------------------------------------------------------------ */

  function workerUrl(worker) {
    return safe(function () { return String(worker.scriptURL || ""); }, "");
  }

  function ensureWorkerInfo(worker, kind) {
    var existing = state.workerInfo.get(worker);
    if (existing) return existing;
    var info = {
      id: (kind === "sharedWorker" ? "sw-" : "worker-") + randomId().slice(0, 8),
      kind: kind || "worker",
      url: workerUrl(worker),
      closed: false,
      hub: null,
      worker: worker
    };
    state.workerInfo.set(worker, info);
    state.workerById.set(info.id, info);
    trimMap(state.workerById, 500);
    return info;
  }

  function ensureWorkerHub(worker) {
    var info = state.workerInfo.get(worker);
    if (!info) info = ensureWorkerInfo(worker);
    if (info.hub || info.closed) return info;
    var hub = function (event) {
      if (!state.active || info.closed) return;
      var snapshot = captureData(event.data);
      var record = buildMessageRecord("in", info.kind, {
        data: event.data,
        snapshot: snapshot,
        targetOrigin: null,
        target: selfDescriptor(),
        source: { kind: info.kind, id: info.id, href: info.url },
        ports: describeEventPorts(event.ports),
        transfer: transferFromPorts(event.ports),
        status: "delivered",
        meta: { workerId: info.id, workerUrl: info.url, workerKind: info.kind }
      });
      emitMessage(record, { worker: worker, replayValue: cloneForReplay(event.data, snapshot) });
    };
    var errorHub = function (event) {
      if (!state.active || info.closed) return;
      var errorText = safe(function () { return event && event.error && (event.error.message || String(event.error)); }, "Worker deserialization failed");
      var record = buildMessageRecord("in", info.kind, {
        data: null,
        snapshot: captureData(null),
        targetOrigin: null,
        target: selfDescriptor(),
        source: { kind: info.kind, id: info.id, href: info.url },
        status: "error",
        error: errorText || "Worker deserialization failed",
        meta: { workerId: info.id, workerUrl: info.url, workerKind: info.kind, messageError: true }
      });
      emitMessage(record, { worker: worker });
    };
    state.internalFns.add(hub);
    state.internalFns.add(errorHub);
    info.hub = hub;
    info.errorHub = errorHub;
    try {
      state.original.addEventListener.call(worker, "message", hub);
      state.original.addEventListener.call(worker, "messageerror", errorHub);
    } catch (error) { /* ignore */ }
    return info;
  }

  function patchWorkers() {
    var WorkerCtor = window.Worker;
    if (typeof WorkerCtor === "function") {
      wrapConstructor("Worker", WorkerCtor, function (instance) {
        ensureWorkerInfo(instance, "worker");
        ensureWorkerHub(instance);
      });
    }
    var SharedWorkerCtor = window.SharedWorker;
    if (typeof SharedWorkerCtor === "function") {
      wrapConstructor("SharedWorker", SharedWorkerCtor, function (instance, args) {
        var info = ensureWorkerInfo(instance, "sharedWorker");
        info.url = safe(function () {
          return new URL(String(args && args[0] || ""), location.href).href;
        }, workerUrl(instance));
        if (instance.port) {
          var port = ensurePortInfo(instance.port);
          port.channelId = info.id;
          ensurePortHub(instance.port);
        }
      });
    }
    if (typeof Worker !== "undefined" && Worker.prototype) {
      var post = replaceMethod(Worker.prototype, "postMessage", function (original) {
        return function postMessage(message, transfer) {
          var info = ensureWorkerInfo(this);
          var snapshot = captureData(message);
          var stack = captureStack();
          var meta = currentCommandMeta();
          var record = buildMessageRecord("out", info.kind, {
            data: message,
            snapshot: snapshot,
            targetOrigin: null,
            target: { kind: info.kind, id: info.id, href: info.url },
            source: selfDescriptor(),
            transfer: describeTransfer(transfer),
            status: info.closed ? "error" : "sent",
            error: info.closed ? "Worker is closed" : null,
            replayOf: meta.replayOf || null,
            replyTo: meta.replyTo || null,
            stack: stack,
            stackKind: "initiator",
            meta: { workerId: info.id, workerUrl: info.url, workerKind: info.kind, action: meta.action || "call" }
          });
            var replayValue = cloneForReplay(message, snapshot);
          try {
            var result = Reflect.apply(original, this, arguments);
            emitMessage(record, { worker: this, replayValue: replayValue });
            return result;
          } catch (error) {
            record.status = "error";
            record.error = String(error);
            emitMessage(record, { worker: this, replayValue: replayValue });
            throw error;
          }
        };
      });
      if (post) state.original.workerPostMessage = post.original;
      patchOnMessage(Worker.prototype, "worker", "onmessage");
      patchOnMessage(Worker.prototype, "worker", "onmessageerror");
    }
  }

  /* ------------------------------------------------------------------ */
  /* Service worker interception                                         */
  /* ------------------------------------------------------------------ */

  function serviceWorkerContainer() {
    return safe(function () { return navigator.serviceWorker || null; }, null);
  }

  function patchServiceWorker() {
    var container = serviceWorkerContainer();
    if (!container) return;
    var info = { id: "serviceWorker", kind: "serviceWorker", url: "navigator.serviceWorker", hub: null };
    var hub = function (event) {
      if (!state.active) return;
      if (event.source) state.swWorker = event.source;
      var snapshot = captureData(event.data);
      var record = buildMessageRecord("in", "serviceWorker", {
        data: event.data,
        snapshot: snapshot,
        targetOrigin: null,
        target: selfDescriptor(),
        source: { kind: "serviceWorker", id: "serviceWorker", href: safe(function () { return event.source && event.source.scriptURL; }, "") },
        ports: describeEventPorts(event.ports),
        transfer: transferFromPorts(event.ports),
        status: "delivered",
        meta: { serviceWorker: true }
      });
      emitMessage(record, { sourceObject: event.source || null, replayValue: cloneForReplay(event.data, snapshot) });
    };
    var errorHub = function (event) {
      if (!state.active) return;
      var errorText = safe(function () { return event && event.error && (event.error.message || String(event.error)); }, "Service worker deserialization failed");
      var record = buildMessageRecord("in", "serviceWorker", {
        data: null,
        snapshot: captureData(null),
        targetOrigin: null,
        target: selfDescriptor(),
        source: { kind: "serviceWorker", id: "serviceWorker", href: safe(function () { return event.source && event.source.scriptURL; }, "") },
        status: "error",
        error: errorText || "Service worker deserialization failed",
        meta: { serviceWorker: true, messageError: true }
      });
      emitMessage(record, { sourceObject: event.source || null });
    };
    state.internalFns.add(hub);
    state.internalFns.add(errorHub);
    info.hub = hub;
    info.errorHub = errorHub;
    try {
      state.original.addEventListener.call(container, "message", hub);
      state.original.addEventListener.call(container, "messageerror", errorHub);
    } catch (error) { /* ignore */ }
    state.swWorker = safe(function () { return container.controller; }, null);
    try {
      container.ready.then(function (registration) {
        if (registration && registration.active) state.swWorker = registration.active;
      }).catch(function () { /* no registration in this page */ });
    } catch (error) { /* ignore */ }

    var containerProto = Object.getPrototypeOf(container);
    if (containerProto) {
      var containerPost = replaceMethod(containerProto, "postMessage", function (original) {
        return function postMessage(message, transfer) {
          var snapshot = captureData(message);
          var stack = captureStack();
          var meta = currentCommandMeta();
          var record = buildMessageRecord("out", "serviceWorker", {
            data: message,
            snapshot: snapshot,
            targetOrigin: null,
            target: { kind: "serviceWorker", id: "serviceWorker", href: "navigator.serviceWorker" },
            source: selfDescriptor(),
            transfer: describeTransfer(transfer),
            status: "sent",
            replayOf: meta.replayOf || null,
            replyTo: meta.replyTo || null,
            stack: stack,
            stackKind: "initiator",
            meta: { serviceWorker: true, action: meta.action || "call" }
          });
            var replayValue = cloneForReplay(message, snapshot);
          try {
            var result = Reflect.apply(original, this, arguments);
            emitMessage(record, { replayValue: replayValue });
            return result;
          } catch (error) {
            record.status = "error";
            record.error = String(error);
            emitMessage(record, { replayValue: replayValue });
            throw error;
          }
        };
      });
      if (containerPost) state.original.swPostMessage = containerPost.original;
      patchOnMessage(containerProto, "serviceWorker", "onmessage");
      patchOnMessage(containerProto, "serviceWorker", "onmessageerror");
    }

    if (window.ServiceWorker && ServiceWorker.prototype) {
      var swPost = replaceMethod(ServiceWorker.prototype, "postMessage", function (original) {
        return function postMessage(message, transfer) {
          state.swWorker = this;
          var snapshot = captureData(message);
          var stack = captureStack();
          var meta = currentCommandMeta();
          var record = buildMessageRecord("out", "serviceWorker", {
            data: message,
            snapshot: snapshot,
            targetOrigin: null,
            target: { kind: "serviceWorker", id: "serviceWorker", href: safe(function () { return this.scriptURL; }, "") },
            source: selfDescriptor(),
            transfer: describeTransfer(transfer),
            status: "sent",
            replayOf: meta.replayOf || null,
            replyTo: meta.replyTo || null,
            stack: stack,
            stackKind: "initiator",
            meta: { serviceWorker: true, action: meta.action || "call" }
          });
            var replayValue = cloneForReplay(message, snapshot);
          try {
            var result = Reflect.apply(original, this, arguments);
            emitMessage(record, { replayValue: replayValue });
            return result;
          } catch (error) {
            record.status = "error";
            record.error = String(error);
            emitMessage(record, { replayValue: replayValue });
            throw error;
          }
        };
      });
      if (swPost) state.original.swObjectPostMessage = swPost.original;
    }
  }

  /* ------------------------------------------------------------------ */
  /* window.open tracking and popup messaging                            */
  /* ------------------------------------------------------------------ */

  function refreshFrameMeta() {
    state.frame = buildFrameMeta();
    emit("frame", { meta: state.frame });
  }

  function patchHistory() {
    if (!window.History || !History.prototype) return;
    ["pushState", "replaceState"].forEach(function (name) {
      var patched = replaceMethod(History.prototype, name, function (original) {
        return function () {
          var result = Reflect.apply(original, this, arguments);
          setTimeout(refreshFrameMeta, 0);
          return result;
        };
      });
      if (patched) state.original["history" + name] = patched.original;
    });
  }

  function bindMetaRefresh() {
    var handler = function () { refreshFrameMeta(); };
    var events = [
      [window, "pageshow"],
      [window, "popstate"],
      [window, "hashchange"],
      [document, "DOMContentLoaded"],
      [window, "load"]
    ];
    events.forEach(function (entry) {
      var target = entry[0];
      var type = entry[1];
      try {
        state.original.addEventListener.call(target, type, handler, true);
        state.cleanups.push(function () {
          try { state.original.removeEventListener.call(target, type, handler, true); } catch (error) { /* ignore */ }
        });
      } catch (error) { /* ignore */ }
    });
  }

  function patchWindowOpen() {
    if (typeof window.open !== "function") return;
    var original = window.open;
    var wrapped = copyFnMeta(original, function open(url, target, features) {
      var result = Reflect.apply(original, this, arguments);
      try {
        if (result) {
          var info = { id: "popup-" + randomId().slice(0, 8), url: url ? String(url) : "about:blank", ts: Date.now() };
          state.popups.set(result, info);
          trimMap(state.popups, 100);
          emit("popup", { popup: info });
        }
      } catch (error) { /* ignore */ }
      return result;
    });
    var descriptor = findDescriptor(window, "open");
    if (!descriptor) return;
    var next = {};
    Object.keys(descriptor).forEach(function (key) { next[key] = descriptor[key]; });
    next.value = wrapped;
    applyPatch(window, "open", next);
  }

  /* ------------------------------------------------------------------ */
  /* Native send helpers used by commands                                */
  /* ------------------------------------------------------------------ */

  function sendViaPort(port, message, transfer, meta) {
    if (!port) throw new Error("MessagePort is no longer available");
    if (!state.original.portPostMessage) throw new Error("MessagePort.postMessage is unavailable");
    var info = ensurePortInfo(port);
    var snapshot = captureData(message);
    var route = portRoute(info, "out");
    var record = buildMessageRecord("out", route.channel, {
      data: message,
      snapshot: snapshot,
      targetOrigin: null,
      target: route.target,
      source: route.source,
      transfer: describeTransfer(transfer),
      status: "sent",
      replayOf: meta && meta.replayOf || null,
      replyTo: meta && meta.replyTo || null,
      meta: Object.assign({}, route.meta, { action: meta && meta.action || "send" })
    });
    var args = [message];
    if (transfer && transfer.length) args.push(transfer);
    try {
      Reflect.apply(state.original.portPostMessage, port, args);
    } catch (error) {
      record.status = "error";
      record.error = String(error);
      emitMessage(record, { port: port, replayValue: cloneForReplay(message, snapshot) });
      throw error;
    }
    emitMessage(record, { port: port, replayValue: cloneForReplay(message, snapshot) });
    return record;
  }

  function sendViaChannel(channel, message, meta) {
    if (!channel) throw new Error("BroadcastChannel is no longer available");
    if (!state.original.channelPostMessage) throw new Error("BroadcastChannel.postMessage is unavailable");
    var info = ensureChannelInfo(channel);
    var snapshot = captureData(message);
    var record = buildMessageRecord("out", "broadcast", {
      data: message,
      snapshot: snapshot,
      targetOrigin: null,
      target: { kind: "broadcast", id: info.id, name: info.name },
      source: selfDescriptor(),
      status: "sent",
      replayOf: meta && meta.replayOf || null,
      replyTo: meta && meta.replyTo || null,
      meta: { channelId: info.id, channelName: info.name, action: meta && meta.action || "send" }
    });
    try {
      Reflect.apply(state.original.channelPostMessage, channel, [message]);
    } catch (error) {
      record.status = "error";
      record.error = String(error);
      emitMessage(record, { channel: channel, replayValue: cloneForReplay(message, snapshot) });
      throw error;
    }
    emitMessage(record, { channel: channel, replayValue: cloneForReplay(message, snapshot) });
    return record;
  }

  function sendViaWorker(worker, message, transfer, meta) {
    if (!worker) throw new Error("Worker is no longer available");
    if (worker.port && state.original.portPostMessage) {
      return sendViaPort(worker.port, message, transfer, meta);
    }
    if (!state.original.workerPostMessage) throw new Error("Worker.postMessage is unavailable");
    var info = ensureWorkerInfo(worker);
    var snapshot = captureData(message);
    var record = buildMessageRecord("out", info.kind, {
      data: message,
      snapshot: snapshot,
      targetOrigin: null,
      target: { kind: info.kind, id: info.id, href: info.url },
      source: selfDescriptor(),
      transfer: describeTransfer(transfer),
      status: "sent",
      replayOf: meta && meta.replayOf || null,
      replyTo: meta && meta.replyTo || null,
      meta: { workerId: info.id, workerUrl: info.url, action: meta && meta.action || "send" }
    });
    var args = [message];
    if (transfer && transfer.length) args.push(transfer);
    try {
      Reflect.apply(state.original.workerPostMessage, worker, args);
    } catch (error) {
      record.status = "error";
      record.error = String(error);
      emitMessage(record, { worker: worker, replayValue: cloneForReplay(message, snapshot) });
      throw error;
    }
    emitMessage(record, { worker: worker, replayValue: cloneForReplay(message, snapshot) });
    return record;
  }

  function sendViaServiceWorker(message, transfer, meta) {
    var container = serviceWorkerContainer();
    var worker = state.swWorker || safe(function () { return container && container.controller; }, null);
    var original = state.original.swObjectPostMessage;
    if (!worker || !original) {
      if (!container || !state.original.swPostMessage) throw new Error("Service worker is not available");
      original = state.original.swPostMessage;
      worker = container;
    }
    var snapshot = captureData(message);
    var record = buildMessageRecord("out", "serviceWorker", {
      data: message,
      snapshot: snapshot,
      targetOrigin: null,
      target: { kind: "serviceWorker", id: "serviceWorker", href: safe(function () { return worker.scriptURL || "navigator.serviceWorker"; }, "navigator.serviceWorker") },
      source: selfDescriptor(),
      transfer: describeTransfer(transfer),
      status: "sent",
      replayOf: meta && meta.replayOf || null,
      replyTo: meta && meta.replyTo || null,
      meta: { serviceWorker: true, action: meta && meta.action || "send" }
    });
    var args = [message];
    if (transfer && transfer.length) args.push(transfer);
    try {
      Reflect.apply(original, worker, args);
    } catch (error) {
      record.status = "error";
      record.error = String(error);
      emitMessage(record, { replayValue: cloneForReplay(message, snapshot) });
      throw error;
    }
    emitMessage(record, { replayValue: cloneForReplay(message, snapshot) });
    return record;
  }

  /* ------------------------------------------------------------------ */
  /* Command execution                                                   */
  /* ------------------------------------------------------------------ */

  function cachedEvent(eventId) {
    return state.eventCache.get(eventId) || null;
  }

  function parsePayload(payload, eventId) {
    var cached = cachedEvent(eventId);
    var mode = payload && payload.mode || "auto";
    var text = payload && payload.text;
    if (mode === "original") {
      if (cached && cached.replayValue && cached.replayValue.ok) {
        try { return structuredClone(cached.replayValue.value); }
        catch (error) { return cached.replayValue.value; }
      }
      throw new Error("Original value is unavailable; choose JSON/string mode instead");
    }
    if (mode === "auto") {
      if (cached && cached.replayValue && cached.replayValue.ok) {
        try { return structuredClone(cached.replayValue.value); }
        catch (error) { /* fall through */ }
      }
      if (cached && cached.dataKind === "string") return String(text == null ? "" : text);
      if (cached && (cached.dataKind === "number" || cached.dataKind === "boolean" || cached.dataKind === "null")) {
        if (cached.dataKind === "null") return null;
        return cached.dataKind === "number" ? Number(text) : String(text) === "true";
      }
      try { return JSON.parse(text); } catch (error) { return String(text); }
    }
    switch (mode) {
      case "json": return JSON.parse(text);
      case "string": return String(text == null ? "" : text);
      case "number": return Number(text);
      case "boolean": return String(text) === "true";
      case "null": return null;
      case "undefined": return undefined;
      case "binary": return bytesFromBase64(text).buffer;
      default: return text;
    }
  }

  function resolveTarget(target, eventId) {
    var cached = cachedEvent(eventId);
    var mode = target && target.mode || "original";
    if (mode === "source" || mode === "caller") {
      if (!cached || !cached.sourceWindow) throw new Error("The source window is no longer available");
      return { window: cached.sourceWindow, origin: cached.sourceOrigin === "null" ? "*" : cached.sourceOrigin };
    }
    if (mode === "original") {
      if (!cached || !cached.targetWindow) throw new Error("The original target window is no longer available");
      return { window: cached.targetWindow, origin: target && target.targetOrigin || cached.targetOrigin };
    }
    if (mode === "self") return { window: window, origin: target && target.targetOrigin || "*" };
    if (mode === "parent") return { window: window.parent, origin: target && target.targetOrigin || "*" };
    if (mode === "top") return { window: window.top, origin: target && target.targetOrigin || "*" };
    if (mode === "opener") {
      if (!window.opener) throw new Error("window.opener is not available");
      return { window: window.opener, origin: target && target.targetOrigin || "*" };
    }
    if (mode === "path") {
      var path = target && target.path;
      if (!Array.isArray(path)) throw new Error("A frame path is required");
      var ref = window.top;
      for (var i = 0; i < path.length; i++) {
        ref = safe(function () { return ref.frames[path[i]]; }, null);
        if (!ref) throw new Error("Frame path no longer exists: " + path.join("."));
      }
      return { window: ref, origin: target && target.targetOrigin || "*" };
    }
    if (mode === "popup") {
      var popupId = target && target.popupId;
      var found = null;
      state.popups.forEach(function (info, win) {
        if (info.id === popupId) found = win;
      });
      if (!found) throw new Error("Popup is no longer available");
      return { window: found, origin: target && target.targetOrigin || "*" };
    }
    throw new Error("Unsupported target mode: " + mode);
  }

  function executeCommand(command) {
    var requestId = command.requestId || null;
    try {
      if (!state.active) throw new Error("Agent is inactive");
      if (command.action === "ping") {
        emit("command", { requestId: requestId, ok: true, result: { frame: buildFrameMeta(), listeners: snapshotListeners() } });
        return;
      }
      if (command.action === "clearCache") {
        state.eventCache.clear();
        emit("command", { requestId: requestId, ok: true, result: { cleared: true } });
        return;
      }
      if (command.action !== "send") throw new Error("Unsupported command: " + command.action);

      var payload = parsePayload(command.payload || {}, command.eventId);
      var transfer = [];
      if (command.payload && command.payload.mode === "binary" && payload instanceof ArrayBuffer) {
        transfer = [payload];
      }
      var meta = {
        replayOf: command.eventId || null,
        replyTo: command.replyTo || null,
        action: command.action
      };
      var via = command.via || "window";
      var record = null;
      if (via === "window") {
        var resolved = resolveTarget(command.target || { mode: "original" }, command.eventId);
        record = sendWindowMessage(resolved.window, payload, resolved.origin, transfer, meta);
      } else if (via === "port") {
        var port = null;
        if (command.portId && state.portById.has(command.portId)) port = state.portById.get(command.portId).port;
        if (!port) {
          var cachedPort = cachedEvent(command.eventId);
          port = cachedPort && cachedPort.port;
        }
        if (!port && command.eventId) {
          var viaPort = state.portById.get(command.eventId);
          if (viaPort) port = viaPort.port;
        }
        record = sendViaPort(port, payload, transfer, meta);
      } else if (via === "broadcast") {
        var channel = null;
        if (command.channelId && state.channelById.has(command.channelId)) channel = state.channelById.get(command.channelId).channel;
        if (!channel) {
          var cachedChannel = cachedEvent(command.eventId);
          channel = cachedChannel && cachedChannel.channel;
        }
        if (!channel && command.channelName && typeof BroadcastChannel === "function") {
          channel = new BroadcastChannel(String(command.channelName));
          state.internalChannel = channel;
        }
        if (!channel) throw new Error("BroadcastChannel is no longer available");
        record = sendViaChannel(channel, payload, meta);
      } else if (via === "worker" || via === "sharedWorker") {
        var worker = null;
        if (command.workerId && state.workerById.has(command.workerId)) worker = state.workerById.get(command.workerId).worker;
        if (!worker) {
          var cachedWorker = cachedEvent(command.eventId);
          worker = cachedWorker && cachedWorker.worker;
        }
        if (!worker && command.eventId) {
          var viaWorker = state.workerById.get(command.eventId);
          if (viaWorker) worker = viaWorker.worker;
        }
        if (worker && worker.port && !state.workerInfo.has(worker)) worker = worker.port;
        record = sendViaWorker(worker, payload, transfer, meta);
      } else if (via === "serviceWorker") {
        record = sendViaServiceWorker(payload, transfer, meta);
      } else {
        throw new Error("Unsupported channel: " + via);
      }
      emit("command", { requestId: requestId, ok: true, result: { eventId: record && record.id } });
    } catch (error) {
      emit("command", {
        requestId: requestId,
        ok: false,
        error: String(error && error.message || error),
        action: command.action || null,
        eventId: command.eventId || null,
        stack: clip(String(error && error.stack || ""), 4000)
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Lifecycle                                                           */
  /* ------------------------------------------------------------------ */

  function destroy() {
    if (!state.active) return;
    state.active = false;
    state.ready = false;
    for (var i = state.timers.length - 1; i >= 0; i--) {
      try { clearInterval(state.timers[i]); clearTimeout(state.timers[i]); } catch (error) { /* ignore */ }
    }
    state.timers = [];
    for (var c = state.cleanups.length - 1; c >= 0; c--) {
      try { state.cleanups[c](); } catch (error) { /* ignore */ }
    }
    state.cleanups = [];
    for (var p = state.patches.length - 1; p >= 0; p--) {
      var patch = state.patches[p];
      try {
        if (patch.previous) Object.defineProperty(patch.target, patch.prop, patch.previous);
        else delete patch.target[patch.prop];
      } catch (error) { /* ignore */ }
    }
    state.patches = [];
    try { if (state.port) state.port.close(); } catch (error) { /* ignore */ }
    state.port = null;
    state.eventCache.clear();
    state.portById.clear();
    state.workerById.clear();
    state.channelById.clear();
    state.popups.clear();
    state.listeners.clear();
    try { delete window[AGENT_KEY]; } catch (error) { /* ignore */ }
  }

  function init() {
    state.framePath = safe(computeFramePath, []);
    state.frame = buildFrameMeta();
    state.original.postMessage = window.postMessage;
    state.original.addEventListener = EventTarget.prototype.addEventListener;
    state.original.removeEventListener = EventTarget.prototype.removeEventListener;

    startHandshake();

    patchEventTarget();
    /*
     * Do not wrap window.postMessage. A wrapper installed on the target window
     * executes in the target realm, so the native call reports event.source as
     * the target instead of the caller. That breaks reply-style page code.
     * Incoming "message" events below preserve source/origin and cover every
     * delivery; outgoing calls are represented once, at the receiving frame.
     */
    patchOnMessage(window, "window", "onmessage");
    patchOnMessage(window, "window", "onmessageerror");
    patchMessagePort();
    patchBroadcastChannel();
    patchWorkers();
    patchServiceWorker();
    patchWindowOpen();
    patchHistory();
    bindMetaRefresh();

    state.internalFns.add(windowMessageHub);
    state.internalFns.add(windowMessageErrorHub);
    try {
      state.original.addEventListener.call(window, "message", windowMessageHub, true);
      state.original.addEventListener.call(window, "messageerror", windowMessageErrorHub, true);
      state.cleanups.push(function () {
        try { state.original.removeEventListener.call(window, "message", windowMessageHub, true); } catch (error) { /* ignore */ }
        try { state.original.removeEventListener.call(window, "messageerror", windowMessageErrorHub, true); } catch (error) { /* ignore */ }
      });
    } catch (error) { /* ignore */ }

    emit("frame", { meta: buildFrameMeta() });
    emit("ready", {
      meta: buildFrameMeta(),
      capabilities: {
        window: true,
        messagePort: typeof MessageChannel === "function",
        broadcastChannel: typeof BroadcastChannel === "function",
        worker: typeof Worker === "function",
        sharedWorker: typeof SharedWorker === "function",
        serviceWorker: safe(function () { return !!navigator.serviceWorker; }, false)
      }
    });
  }

  var api = {
    version: VERSION,
    destroy: destroy,
    command: executeCommand,
    frame: function () { return buildFrameMeta(); },
    listeners: function () { return snapshotListeners(); },
    stats: function () { return { cached: state.eventCache.size, ports: state.portById.size, workers: state.workerById.size, channels: state.channelById.size, listeners: state.listeners.size, ready: state.ready }; }
  };
  try {
    Object.defineProperty(window, AGENT_KEY, { value: api, configurable: true, enumerable: false, writable: false });
  } catch (error) {
    window[AGENT_KEY] = api;
  }

  init();
})();
