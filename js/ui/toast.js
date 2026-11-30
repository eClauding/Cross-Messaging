import { el } from "../core/utils/dom.js";

export function toast(container, text, kind = "", duration = 3400) {
  if (!container) return;
  const node = el("div", { className: "toast " + (kind || ""), textContent: String(text || "") });
  container.appendChild(node);
  while (container.children.length > 5) container.firstElementChild.remove();
  setTimeout(() => {
    node.style.opacity = "0";
    node.style.transform = "translateY(4px)";
    node.style.transition = "opacity .16s, transform .16s";
    setTimeout(() => node.remove(), 180);
  }, duration);
}
