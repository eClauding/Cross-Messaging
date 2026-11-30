export function frameKey(tabId, frameId) {
  return String(tabId) + ":" + String(frameId);
}

export function splitFrameKey(key) {
  const parts = String(key || "").split(":");
  return { tabId: Number(parts[0]), frameId: Number(parts[1]) };
}

export function pathLabel(path) {
  if (!Array.isArray(path) || path.length === 0) return "top";
  return "frame " + path.join(".");
}

export function descriptorLabel(descriptor) {
  if (!descriptor) return "unknown";
  if (descriptor.kind === "self") return "self " + pathLabel(descriptor.path);
  if (descriptor.kind === "caller") {
    return "caller " + shortUrl(descriptor.href) + (descriptor.line ? ":" + descriptor.line : "");
  }
  if (descriptor.kind === "window") {
    return "window " + (descriptor.path ? pathLabel(descriptor.path) : shortUrl(descriptor.href));
  }
  if (descriptor.kind === "port") {
    return "port " + (descriptor.id || "?") + (descriptor.channelId ? " · " + descriptor.channelId : "");
  }
  if (descriptor.kind === "broadcast") {
    return "broadcast \"" + (descriptor.name || "?") + "\"";
  }
  if (descriptor.kind === "worker" || descriptor.kind === "sharedWorker") {
    return descriptor.kind + " " + shortUrl(descriptor.href || descriptor.url);
  }
  if (descriptor.kind === "serviceWorker") return "service worker";
  if (descriptor.kind === "unknown") return "unknown source";
  return descriptor.kind || "descriptor";
}

export function shortUrl(url) {
  if (!url) return "(unknown)";
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return (parsed.host || parsed.protocol) + path;
  } catch (error) {
    return String(url).slice(0, 70);
  }
}

export function originOf(url) {
  try { return new URL(url).origin; } catch (error) { return "null"; }
}

export function frameForDescriptor(descriptor, frames, tabId) {
  if (!descriptor) return null;
  if (Array.isArray(descriptor.path)) {
    const wanted = descriptor.path.join(".");
    const byPath = (frames || []).find((frame) => frame.tabId === tabId && Array.isArray(frame.path) && frame.path.join(".") === wanted);
    if (byPath) return byPath;
  }
  if (descriptor.href || descriptor.url) {
    const href = String(descriptor.href || descriptor.url).replace(/#.*$/, "");
    const byUrl = (frames || []).find((frame) => frame.tabId === tabId && String(frame.url || "").replace(/#.*$/, "") === href);
    if (byUrl) return byUrl;
  }
  return null;
}

export function buildFrameTree(frames, tabId) {
  const list = (frames || []).filter((frame) => frame.tabId === tabId);
  const byId = new Map(list.map((frame) => [frame.frameId, { ...frame, children: [] }]));
  const roots = [];
  for (const node of byId.values()) {
    const parent = node.parentFrameId !== undefined && node.parentFrameId !== null && node.parentFrameId !== -1
      ? byId.get(node.parentFrameId) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (nodes) => {
    nodes.sort((a, b) => {
      const ap = Array.isArray(a.path) ? a.path : [];
      const bp = Array.isArray(b.path) ? b.path : [];
      /*
       * Compare path components as numbers. String comparison puts [0, 10]
       * before [0, 2], which misorders sibling frames once there are ten or
       * more of them.
       */
      const length = Math.min(ap.length, bp.length);
      for (let i = 0; i < length; i += 1) {
        const difference = Number(ap[i]) - Number(bp[i]);
        if (difference) return difference;
      }
      return (ap.length - bp.length) || (a.frameId - b.frameId);
    });
    nodes.forEach((node) => sort(node.children));
  };
  sort(roots);
  return roots;
}

export function flattenFrames(tree, depth = 0, output = []) {
  for (const node of tree) {
    output.push({ frame: node, depth });
    flattenFrames(node.children || [], depth + 1, output);
  }
  return output;
}

export function frameDisplayName(frame) {
  if (!frame) return "unknown frame";
  if (frame.title) return frame.title;
  if (frame.url) {
    try {
      const parsed = new URL(frame.url);
      return parsed.pathname === "/" ? parsed.host : parsed.host + parsed.pathname;
    } catch (error) { return String(frame.url); }
  }
  return "frame " + frame.frameId;
}

export function frameShortUrl(frame) {
  return frame && frame.url ? shortUrl(frame.url) : "(no url)";
}

export function sameRoute(eventA, eventB) {
  if (!eventA || !eventB) return false;
  return eventA.channel === eventB.channel &&
    eventA.sourceFrameKey === eventB.sourceFrameKey &&
    eventA.targetFrameKey === eventB.targetFrameKey;
}
