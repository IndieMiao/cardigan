// C-984: apply the theme picked in 设置 → 外观 before the first paint. A classic
// script in <head> because the CSP forbids inline scripts. Keep the key and the
// values in step with src/theme-preference.ts.
try {
  const theme = window.localStorage.getItem("cardigan.theme");
  if (theme === "light" || theme === "dark") {
    document.documentElement.setAttribute("data-theme", theme);
  }
} catch {
  // Storage unavailable: follow the system.
}
