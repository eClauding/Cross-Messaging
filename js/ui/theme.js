export function initTheme() {
  const saved = localStorage.getItem("cm:theme");
  const theme = saved === "light" || saved === "dark" ? saved : (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  apply(theme);
  return theme;
}

export function apply(theme) {
  document.body.dataset.theme = theme;
  localStorage.setItem("cm:theme", theme);
}

export function toggleTheme() {
  const next = document.body.dataset.theme === "light" ? "dark" : "light";
  apply(next);
  return next;
}
