import { inferMode, payloadForSend, validatePayload } from "../core/utils/message-data.js";
import { frameForDescriptor } from "../core/utils/frames.js";

export function buildTarget(event, frames) {
  if (!event || event.channel !== "window") return undefined;
  if (event.direction === "in") return { mode: "source" };
  if (event.meta && event.meta.crossFrameCall) {
    if (event.meta.callerWindowFound) {
      return { mode: "caller", targetOrigin: event.meta.callerOrigin === "null" ? "*" : event.meta.callerOrigin };
    }
    const caller = frameForDescriptor({ href: event.meta.callerHref, origin: event.meta.callerOrigin }, frames, event.tabId);
    if (caller && Array.isArray(caller.path) && caller.path.length) {
      return { mode: "path", path: caller.path, targetOrigin: event.meta.callerOrigin === "null" ? "*" : event.meta.callerOrigin };
    }
    if (caller && Array.isArray(caller.path) && caller.path.length === 0) {
      return { mode: "top", targetOrigin: event.meta.callerOrigin === "null" ? "*" : event.meta.callerOrigin };
    }
  }
  return { mode: "original" };
}

export function buildSendCommand(event, text, mode, action = "send", frames = []) {
  if (!event) throw new Error("No message selected");
  let selectedMode = mode || inferMode(event);
  if (selectedMode === "auto") selectedMode = inferMode(event);
  if (selectedMode !== "original") validatePayload(text, selectedMode);
  const payload = payloadForSend(text, selectedMode, event);
  const command = {
    action: "send",
    via: event.channel === "channel" ? "port" : (event.channel || "window"),
    eventId: event.id,
    payload,
    replyTo: action === "reply" ? event.id : null
  };
  const target = buildTarget(event, frames);
  if (target) command.target = target;
  const meta = event.meta || {};
  if (event.channel === "port" || event.channel === "channel") {
    command.portId = meta.portId || (event.target && event.target.id) || (event.source && event.source.id) || null;
  } else if (event.channel === "broadcast") {
    command.channelId = meta.channelId || null;
    command.channelName = (event.target && event.target.name) || (event.source && event.source.name) || meta.channelName || null;
  } else if (event.channel === "worker" || event.channel === "sharedWorker") {
    command.workerId = meta.workerId || (event.target && event.target.id) || (event.source && event.source.id) || null;
  }
  return command;
}

export function canSend(event) {
  if (!event) return false;
  if (event.channel === "serviceWorker") return true;
  if (event.channel === "window") {
    if (event.direction === "in") return Boolean(event.source && event.source.kind !== "unknown");
    if (event.meta && event.meta.crossFrameCall) return Boolean(event.meta.callerHref);
    return Boolean(event.target);
  }
  if (event.channel === "port" || event.channel === "channel") return Boolean(event.meta && (event.meta.portId || event.meta.peerPortId));
  if (event.channel === "broadcast") return Boolean((event.target && event.target.name) || (event.source && event.source.name) || (event.meta && event.meta.channelId));
  if (event.channel === "worker" || event.channel === "sharedWorker") return Boolean(event.meta && (event.meta.workerId || event.meta.workerUrl));
  return false;
}

export function routeDescription(event, frames) {
  if (!event) return "";
  if (event.channel === "window") {
    if (event.direction === "in") return "source window of this delivery";
    if (event.meta && event.meta.crossFrameCall) {
      const caller = frameForDescriptor({ href: event.meta.callerHref }, frames, event.tabId);
      return caller ? "frame " + (caller.path || []).join(".") : "calling frame";
    }
    return "original target window";
  }
  if (event.channel === "port") return "the captured MessagePort";
  if (event.channel === "broadcast") return "the captured BroadcastChannel";
  if (event.channel === "worker" || event.channel === "sharedWorker") return "the captured worker";
  if (event.channel === "serviceWorker") return "the page service worker";
  return "the captured route";
}


