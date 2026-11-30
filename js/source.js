const MAX_LINES = 30000;
const params = new URLSearchParams(location.search);
const rawUrl = params.get("url") || "";
function positive(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
}
const targetLine = positive(params.get("line"));
const targetColumn = positive(params.get("column"));

const ui = {
  name: document.getElementById("source-name"),
  url: document.getElementById("source-url"),
  location: document.getElementById("source-location"),
  copy: document.getElementById("copy-location"),
  original: document.getElementById("open-original"),
  status: document.getElementById("source-status"),
  code: document.getElementById("source-code"),
  meta: document.getElementById("source-meta")
};

function allowedUrl(value) {
  try {
    const parsed = new URL(value);
    return ["http:", "https:", "file:"].includes(parsed.protocol);
  } catch (error) { return false; }
}

function fileName(value) {
  try {
    const parsed = new URL(value);
    const parts = parsed.pathname.split("/").filter(Boolean);
    return decodeURIComponent(parts[parts.length - 1] || parsed.hostname || "Source");
  } catch (error) { return "Source"; }
}

function setTheme() {
  const saved = localStorage.getItem("cm:theme");
  document.body.dataset.theme = saved === "light" || saved === "dark"
    ? saved
    : (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
}

function showError(message) {
  ui.status.className = "source-status error";
  ui.status.textContent = message;
  const path = document.createElement("span");
  path.className = "path";
  path.textContent = rawUrl || "(no URL)";
  ui.status.appendChild(path);
  ui.code.hidden = true;
  ui.meta.textContent = "";
}

function isIdentifierChar(value) {
  return /[A-Za-z0-9_$]/.test(value) || (value && value.charCodeAt(0) > 127);
}

function highlightRange(value, offset) {
  const fallback = Math.min(Math.max(0, offset), value.length);
  let start = Math.min(fallback, Math.max(0, value.length - 1));
  let end = start + 1;
  if (!isIdentifierChar(value.charAt(start))) return { start, end };
  while (start > 0 && isIdentifierChar(value.charAt(start - 1))) start -= 1;
  while (end < value.length && isIdentifierChar(value.charAt(end))) end += 1;

  let expanded = true;
  while (expanded) {
    expanded = false;
    if (start >= 3 && value[start - 1] === "." && value[start - 2] === "?" && isIdentifierChar(value[start - 3])) {
      start -= 3;
      while (start > 0 && isIdentifierChar(value.charAt(start - 1))) start -= 1;
      expanded = true;
    } else if (start >= 2 && value[start - 1] === "." && isIdentifierChar(value[start - 2])) {
      start -= 2;
      while (start > 0 && isIdentifierChar(value.charAt(start - 1))) start -= 1;
      expanded = true;
    }
    if (end + 2 < value.length && value[end] === "?" && value[end + 1] === "." && isIdentifierChar(value[end + 2])) {
      end += 3;
      while (end < value.length && isIdentifierChar(value.charAt(end))) end += 1;
      expanded = true;
    } else if (end + 1 < value.length && value[end] === "." && isIdentifierChar(value[end + 1])) {
      end += 2;
      while (end < value.length && isIdentifierChar(value.charAt(end))) end += 1;
      expanded = true;
    }
  }
  return { start, end };
}

function render(text) {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  let start = 1;
  let visible = total;
  if (total > MAX_LINES) {
    start = Math.max(1, targetLine - Math.floor(MAX_LINES / 2));
    const end = Math.min(total, start + MAX_LINES - 1);
    start = Math.max(1, end - MAX_LINES + 1);
    visible = end - start + 1;
  }
  const fragment = document.createDocumentFragment();
  for (let offset = 0; offset < visible; offset += 1) {
    const number = start + offset;
    const row = document.createElement("div");
    row.className = "source-line" + (number === targetLine ? " target" : "");
    row.id = "L" + number;
    const gutter = document.createElement("span");
    gutter.className = "line-no";
    gutter.textContent = String(number);
    const code = document.createElement("span");
    code.className = "line-text";
    const value = lines[number - 1];
    if (number === targetLine) {
      const range = highlightRange(value, targetColumn - 1);
      code.append(document.createTextNode(value.slice(0, range.start)));
      const mark = document.createElement("span");
      mark.className = "target-column";
      mark.textContent = value.slice(range.start, range.end) || " ";
      code.append(mark);
      code.append(document.createTextNode(value.slice(range.end)));
    } else {
      code.textContent = value || " ";
    }
    row.append(gutter, code);
    fragment.appendChild(row);
  }
  ui.code.replaceChildren(fragment);
  ui.code.hidden = false;
  ui.status.remove();
  const count = total.toLocaleString();
  const shown = visible < total
    ? " · showing lines " + start.toLocaleString() + "–" + (start + visible - 1).toLocaleString()
    : "";
  ui.meta.textContent = count + (total === 1 ? " line" : " lines") + shown;
  if (targetLine > total) {
    ui.meta.textContent += " · requested line " + targetLine + " is beyond the end of the source";
    return;
  }
  requestAnimationFrame(() => {
    const row = document.getElementById("L" + targetLine);
    const mark = row && row.querySelector(".target-column");
    if (mark) mark.scrollIntoView({ block: "center", inline: "center" });
    else if (row) row.scrollIntoView({ block: "center" });
  });
}

async function load() {
  if (!rawUrl) { showError("No source URL was provided."); return; }
  if (!allowedUrl(rawUrl)) { showError("This source URL cannot be opened in the viewer."); return; }
  let response;
  try {
    response = await fetch(rawUrl, { credentials: "include", cache: "no-cache" });
  } catch (error) {
    try {
      response = await fetch(rawUrl, { credentials: "omit", cache: "no-cache" });
    } catch (fallbackError) {
      showError("Could not read this source. The file may be unavailable, or the server may block extension requests.");
      return;
    }
  }
  if (!response.ok) {
    showError("The server returned HTTP " + response.status + " for this source.");
    return;
  }
  try {
    render(await response.text());
  } catch (error) {
    showError("The source could not be decoded as text.");
  }
}

setTheme();
const title = fileName(rawUrl);
ui.name.textContent = title;
ui.url.textContent = rawUrl || "(no source URL)";
ui.location.textContent = rawUrl ? "line " + targetLine + " : " + targetColumn : "";
document.title = title + " · Cross Messaging";
if (allowedUrl(rawUrl)) ui.original.href = rawUrl;
else ui.original.hidden = true;
ui.copy.addEventListener("click", async () => {
  const value = rawUrl + ":" + targetLine + ":" + targetColumn;
  try {
    await navigator.clipboard.writeText(value);
    ui.copy.textContent = "Copied";
  } catch (error) {
    ui.copy.textContent = "Copy failed";
  }
  setTimeout(() => { ui.copy.textContent = "Copy location"; }, 1400);
});
load();