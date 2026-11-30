/*
 * Cross Messaging - isolated world bridge
 *
 * Hands a private MessagePort to the MAIN world agent, relays captured records
 * to the extension service worker, and forwards commands back into the page.
 */
(function () {
  "use strict";

  var BRIDGE_KEY = "__CROSS_MESSAGING_BRIDGE__";
  var VERSION = "1.0.0";
  var HELLO_KEY = "__cross_messaging_hello__";
  var CONFIG_KEY = "__cross_messaging_config__";
  /*
   * Capture before the MAIN-world agent patches MessagePort.prototype. The
   * bridge channel is private transport, not page traffic; it must never be
   * recorded as a captured message or intercepted by the page instrumentation.
   */
  var nativePortPostMessage = MessagePort.prototype.postMessage;

  if (window[BRIDGE_KEY] && typeof window[BRIDGE_KEY].destroy === "function") {
    try { window[BRIDGE_KEY].destroy(); } catch (error) { /* ignore */ }
  }

  var state = {
    port: null,
    ready: false,
    nonce: null,
    destroyed: false,
    onWindowMessage: null,
    onRuntimeMessage: null
  };
  /* Probe requests waiting for a reply from the MAIN-world agent. */
  var pendingProbes = new Map();

  function sendToBackground(record) {
    if (state.destroyed) return;
    try {
      var promise = chrome.runtime.sendMessage({ cm: 1, kind: "cm:agent", payload: record });
      if (promise && typeof promise.catch === "function") promise.catch(function () { /* worker asleep or reloading */ });
    } catch (error) {
      /* extension context invalidated */
    }
  }

  function relayAgentRecord(record) {
    if (!record || record.cm !== 1) return;
    sendToBackground(record);
  }

  function closePort() {
    var port = state.port;
    state.port = null;
    state.ready = false;
    pendingProbes.forEach(function (probe) { probe.finish(false); });
    pendingProbes.clear();
    if (!port) return;
    try { port.onmessage = null; } catch (error) { /* ignore */ }
    try { port.close(); } catch (error) { /* ignore */ }
  }

  function acceptHello(event) {
    if (state.destroyed) return;
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== "object" || typeof data[HELLO_KEY] !== "string") return;
    var nonce = data[HELLO_KEY];
    /*
     * The agent repeats hello every 20 ms until it receives the port. A hello
     * already in flight can arrive just after the handshake completed; without
     * this guard it would replace a working channel with one the agent ignores,
     * silently losing records and commands.
     *
     * Once a channel is live, ignore every later hello, including one with a
     * different nonce. Otherwise any page script could post a hello, make the
     * bridge close the real agent's port, and receive the private port itself
     * (including replay commands) or feed forged records to the panel. The real
     * agent's first hello happens at document_start before page scripts run.
     * Re-injection destroys and rebuilds this bridge, so a new agent can still
     * establish a fresh channel.
     */
    if (state.ready && state.port) return;
    state.nonce = nonce;
    var channel = new MessageChannel();
    closePort();
    state.port = channel.port1;
    try { state.port.__cmBridgePort = true; } catch (error) { /* ignore */ }
    state.port.onmessage = function (messageEvent) {
      var data = messageEvent.data;
      if (data && data.cm === 1 && data.type === "command" && data.requestId && pendingProbes.has(data.requestId)) {
        var probe = pendingProbes.get(data.requestId);
        pendingProbes.delete(data.requestId);
        probe.finish(true);
        return;
      }
      relayAgentRecord(data);
    };
    var config = {};
    config[CONFIG_KEY] = nonce;
    try {
      window.postMessage(config, "*", [channel.port2]);
      state.ready = true;
    } catch (error) {
      closePort();
    }
  }

  /*
   * The bridge can answer chrome.tabs.sendMessage even when the MAIN-world
   * agent has been destroyed (for example by page code). Ask the agent over the
   * private port so re-injection can distinguish a live agent from a stale
   * frame instead of trusting a cached "connected" flag.
   */
  function probeAgent(sendResponse) {
    if (!state.port) {
      if (sendResponse) sendResponse({ ok: false, ready: false });
      return;
    }
    var requestId = "probe-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    var finished = false;
    var timer = setTimeout(function () { finish(false); }, 500);
    function finish(ok) {
      if (finished) return;
      finished = true;
      pendingProbes.delete(requestId);
      clearTimeout(timer);
      try { if (sendResponse) sendResponse({ ok: ok, ready: state.ready }); } catch (error) { /* tab closed */ }
    }
    pendingProbes.set(requestId, { finish: finish });
    try {
      nativePortPostMessage.call(state.port, { cm: 2, action: "ping", requestId: requestId });
    } catch (error) {
      finish(false);
    }
  }

  function onRuntimeMessage(message, sender, sendResponse) {
    if (!message || message.cm !== 1) return;
    if (message.kind === "cm:command") {
      if (!state.port) {
        if (sendResponse) sendResponse({ ok: false, error: "Cross Messaging agent is not ready in this frame" });
        return;
      }
      try {
        nativePortPostMessage.call(state.port, Object.assign({ cm: 2 }, message.command));
        if (sendResponse) sendResponse({ ok: true });
      } catch (error) {
        if (sendResponse) sendResponse({ ok: false, error: String(error) });
      }
      return;
    }
    if (message.kind === "cm:probe") {
      /*
       * probeAgent answers asynchronously over the private port. Returning true
       * keeps the sendResponse channel open; without it Chrome closes the
       * channel immediately, every probe looks dead, and injectExistingFrames
       * destroys healthy agents (losing their cached ports and captures).
       */
      probeAgent(sendResponse);
      return true;
    }
    if (message.kind === "cm:ping") {
      if (sendResponse) sendResponse({ ok: true, ready: state.ready, version: VERSION });
    }
  }

  state.onWindowMessage = acceptHello;
  state.onRuntimeMessage = onRuntimeMessage;
  window.addEventListener("message", state.onWindowMessage, true);
  try { chrome.runtime.onMessage.addListener(state.onRuntimeMessage); } catch (error) { /* ignore */ }

  function destroy() {
    if (state.destroyed) return;
    state.destroyed = true;
    try { window.removeEventListener("message", state.onWindowMessage, true); } catch (error) { /* ignore */ }
    try { chrome.runtime.onMessage.removeListener(state.onRuntimeMessage); } catch (error) { /* ignore */ }
    closePort();
    try { delete window[BRIDGE_KEY]; } catch (error) { /* ignore */ }
  }

  try {
    Object.defineProperty(window, BRIDGE_KEY, {
      value: { version: VERSION, destroy: destroy, ready: function () { return state.ready; }, stats: function () { return { ready: state.ready, hasPort: !!state.port, nonce: state.nonce }; } },
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    window[BRIDGE_KEY] = { version: VERSION, destroy: destroy, ready: function () { return state.ready; } };
  }
})();
