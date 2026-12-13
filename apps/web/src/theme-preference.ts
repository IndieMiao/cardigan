/**
 * C-984: the colour theme chosen in 设置 → 外观, kept in this browser only.
 *
 * "system" leaves `<html>` without `data-theme`, so theme.css follows
 * `prefers-color-scheme`; "light" / "dark" set the attribute and override it.
 * `public/theme.js` applies the stored choice before the first paint; keep its
 * key and values in step with this file.
 */
export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "cardigan.theme";

const listeners = new Set<() => void>();
/** The choice shown this session; undefined until first read from storage. */
let current: ThemePreference | undefined;

/** What the next page load starts with; unreadable storage means the system. */
export function storedThemePreference(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

function apply(preference: ThemePreference) {
  const root = document.documentElement;
  if (preference === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", preference);
}

function show(preference: ThemePreference) {
  current = preference;
  apply(preference);
  for (const listener of listeners) listener();
}

export function themePreference(): ThemePreference {
  current ??= storedThemePreference();
  return current;
}

export function subscribeThemePreference(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Show the choice at once and keep it for the next load. When storage refuses
 * the write the choice still holds for this session, and the next load falls
 * back to the system (the stored value is dropped if it can be).
 */
export function setThemePreference(preference: ThemePreference) {
  show(preference);
  try {
    if (preference === "system")
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    try {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {
      // Storage is unavailable altogether; the next load reads nothing.
    }
  }
}

/**
 * Apply the stored choice (again, in case `theme.js` did not load) and follow
 * choices made in other tabs of this browser.
 */
export function watchThemePreference() {
  show(storedThemePreference());
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null)
      show(storedThemePreference());
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
