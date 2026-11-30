const CHANNEL_LABELS = {
  window: "window",
  port: "MessagePort",
  broadcast: "BroadcastChannel",
  worker: "Worker",
  sharedWorker: "SharedWorker",
  serviceWorker: "ServiceWorker",
  channel: "MessageChannel"
};

export function channelLabel(channel) {
  return CHANNEL_LABELS[channel] || String(channel || "message");
}

export function formatClock(ts) {
  const date = new Date(Number(ts) || Date.now());
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, "0")).join(":") +
    "." + String(date.getMilliseconds()).padStart(3, "0");
}

export function formatFullTime(ts) {
  try { return new Date(Number(ts)).toLocaleString(); } catch (error) { return ""; }
}

export function formatBytes(size) {
  const value = Number(size) || 0;
  if (value < 1024) return value + " B";
  if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10240 ? 1 : 0) + " KB";
  return (value / (1024 * 1024)).toFixed(1) + " MB";
}

export function safeJson(value, indent = 2) {
  try { return JSON.stringify(value, null, indent); }
  catch (error) { return String(value); }
}

export function inferMode(message) {
  if (!message) return "auto";
  const kind = message.dataKind;
  if (kind === "string") return "string";
  if (kind === "number") return "number";
  if (kind === "boolean") return "boolean";
  if (kind === "null") return "null";
  if (kind === "undefined") return "undefined";
  if (kind === "ArrayBuffer" || kind === "Uint8Array" || /Array$/.test(kind || "")) return "binary";
  if (kind === "object" || kind === "array") return "json";
  return "auto";
}

export function editablePayload(message) {
  if (!message) return "";
  const kind = message.dataKind;
  const data = message.data;
  if (kind === "string") return String(data == null ? "" : data);
  if (kind === "undefined") return "";
  if (kind === "number" || kind === "boolean" || kind === "null") return String(data);
  if (kind === "ArrayBuffer" || kind === "Uint8Array" || /Array$/.test(kind || "")) {
    return data && data.base64 ? data.base64 : "";
  }
  if (kind === "object" || kind === "array") return safeJson(data, 2);
  return String(message.rawText || message.preview || "");
}

export function payloadForSend(text, mode, message) {
  const selected = mode || inferMode(message);
  if (selected === "original") return { mode: "original" };
  if (selected === "auto") {
    const kind = message && message.dataKind;
    if (kind === "string") return { mode: "string", text: String(text) };
    if (kind === "number" || kind === "boolean" || kind === "null" || kind === "undefined") {
      return { mode: kind, text: String(text) };
    }
    if (kind === "ArrayBuffer" || /Array$/.test(kind || "")) return { mode: "binary", text: String(text) };
    return { mode: "json", text: String(text) };
  }
  return { mode: selected, text: String(text) };
}

export function validatePayload(text, mode) {
  if (mode === "json" || mode === "auto") {
    if (!text.trim()) throw new Error("Payload is empty");
    try { JSON.parse(text); } catch (error) { throw new Error("Invalid JSON: " + error.message); }
    return true;
  }
  if (mode === "number") {
    if (!text.trim() || Number.isNaN(Number(text))) throw new Error("Payload is not a number");
    return true;
  }
  if (mode === "boolean") {
    if (!/^(true|false)$/i.test(text.trim())) throw new Error("Use true or false");
    return true;
  }
  if (mode === "binary") {
    if (!/^[A-Za-z0-9+/=\s]*$/.test(text)) throw new Error("Binary payload must be base64");
    return true;
  }
  return true;
}

export function rawDump(message) {
  if (!message) return "";
  const copy = { ...message };
  delete copy.data;
  delete copy.rawText;
  return safeJson(copy, 2);
}

export function messagePreview(message) {
  if (!message) return "";
  return String(message.preview || message.rawText || message.dataKind || "").replace(/\s+/g, " ").trim();
}

export function directionLabel(direction) {
  return direction === "in" ? "Delivered" : "Outgoing";
}

export function statusLabel(message) {
  if (!message) return "";
  if (message.status === "error") return "error";
  return message.status || "sent";
}

export function messageUrl(message) {
  if (!message) return "";
  const candidates = [
    message.source && message.source.href,
    message.frame && (message.frame.url || message.frame.href),
    message.target && message.target.href,
    message.tabUrl
  ];
  for (const candidate of candidates) {
    if (candidate) return String(candidate);
  }
  return "";
}

export function shortOrigin(origin) {
  const value = String(origin || "null");
  if (value === "null" || value === "undefined") return "opaque";
  try {
    const parsed = new URL(value);
    return parsed.host || parsed.protocol.replace(":", "");
  } catch (error) {
    return value.replace(/^https?:\/\//, "").slice(0, 48);
  }
}

export function targetOriginLabel(targetOrigin) {
  if (targetOrigin === null || targetOrigin === undefined || targetOrigin === "") return "(not set)";
  return String(targetOrigin);
}
