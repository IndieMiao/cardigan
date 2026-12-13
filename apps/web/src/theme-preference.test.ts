// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import {
  setThemePreference,
  storedThemePreference,
  subscribeThemePreference,
  THEME_STORAGE_KEY,
  themePreference,
  watchThemePreference,
} from "./theme-preference.js";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");
const root = document.documentElement;

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  root.removeAttribute("data-theme");
});

test("follows the system by default: no stored choice, no data-theme", () => {
  expect(storedThemePreference()).toBe("system");
  const stop = watchThemePreference();
  expect(themePreference()).toBe("system");
  expect(root.hasAttribute("data-theme")).toBe(false);
  stop();
});

test("a manual theme sets data-theme at once and is kept for the next load", () => {
  const seen = vi.fn();
  const stop = subscribeThemePreference(seen);
  setThemePreference("dark");
  expect(root.getAttribute("data-theme")).toBe("dark");
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  expect(themePreference()).toBe("dark");
  setThemePreference("light");
  expect(root.getAttribute("data-theme")).toBe("light");
  expect(storedThemePreference()).toBe("light");
  setThemePreference("system");
  expect(root.hasAttribute("data-theme")).toBe(false);
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  expect(seen).toHaveBeenCalledTimes(3);
  stop();
});

test("unknown stored values and unreadable storage mean the system", () => {
  window.localStorage.setItem(THEME_STORAGE_KEY, "sepia");
  expect(storedThemePreference()).toBe("system");
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  expect(storedThemePreference()).toBe("system");
});

test("a refused write still shows the choice this session and drops the stored one", () => {
  window.localStorage.setItem(THEME_STORAGE_KEY, "light");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  setThemePreference("dark");
  expect(root.getAttribute("data-theme")).toBe("dark");
  expect(themePreference()).toBe("dark");
  // Next load starts from the system, not from the older choice.
  expect(storedThemePreference()).toBe("system");
});

test("storage that refuses every call leaves the session choice in place", () => {
  for (const method of ["setItem", "removeItem"] as const)
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new Error("SecurityError");
    });
  expect(() => setThemePreference("light")).not.toThrow();
  expect(root.getAttribute("data-theme")).toBe("light");
  expect(themePreference()).toBe("light");
});

test("a choice made in another tab of this browser applies here too", () => {
  const stop = watchThemePreference();
  window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
  window.dispatchEvent(
    new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "dark" }),
  );
  expect(root.getAttribute("data-theme")).toBe("dark");
  expect(themePreference()).toBe("dark");
  window.localStorage.clear();
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
  expect(root.hasAttribute("data-theme")).toBe(false);
  stop();
  window.localStorage.setItem(THEME_STORAGE_KEY, "light");
  window.dispatchEvent(
    new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "light" }),
  );
  expect(root.hasAttribute("data-theme")).toBe(false);
});

test("theme.js applies the stored choice before the app loads", () => {
  const boot = read("../public/theme.js");
  const run = (getItem: () => string | null) => {
    const attributes = new Map<string, string>();
    runInNewContext(boot, {
      window: { localStorage: { getItem } },
      document: {
        documentElement: {
          setAttribute: (name: string, value: string) =>
            attributes.set(name, value),
        },
      },
    });
    return attributes.get("data-theme");
  };
  expect(boot).toContain(`"${THEME_STORAGE_KEY}"`);
  expect(run(() => "dark")).toBe("dark");
  expect(run(() => "light")).toBe("light");
  expect(run(() => "system")).toBeUndefined();
  expect(run(() => null)).toBeUndefined();
  expect(
    run(() => {
      throw new Error("SecurityError");
    }),
  ).toBeUndefined();
});

test("index.html loads theme.js as a blocking script ahead of the app and styles", () => {
  const html = read("../index.html");
  const head = html.slice(0, html.indexOf("</head>"));
  expect(head).toContain('<script src="/theme.js"></script>');
  expect(head).not.toMatch(/<script[^>]*theme\.js[^>]*(async|defer|module)/);
  expect(html.indexOf("/theme.js")).toBeLessThan(html.indexOf("main.tsx"));
});

/** Declarations of the `{…}` block that `marker` opens, in source order. */
const block = (css: string, marker: string) => {
  const at = css.indexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  const start = at + marker.length;
  return css
    .slice(start, css.indexOf("}", start))
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean);
};

test("the forced dark theme lists the same tokens as the system dark theme", () => {
  const css = read("./components/ui/theme.css");
  const system = block(
    css,
    '@media (prefers-color-scheme: dark) {\n    :root:where(:not([data-theme="light"])) {',
  );
  const forced = block(css, '\n  :root:where([data-theme="dark"]) {');
  expect(system.length).toBeGreaterThan(50);
  expect(system).toContain("color-scheme: dark");
  expect(forced).toEqual(system);
});

test("every dark rule yields to a forced light theme and has a forced dark twin", () => {
  for (const path of ["./components/ui/theme.css", "./styles.css"]) {
    const css = read(path)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    for (const media of css.matchAll(
      /@media \(prefers-color-scheme: dark\) \{ ([^{]+)\{/g,
    )) {
      const selector = media[1]?.trim() ?? "";
      if (path === "./styles.css" && selector === ":root") {
        // Legacy color-scheme only; theme.css sets it in a later layer.
        continue;
      }
      expect(selector).toContain(':root:where(:not([data-theme="light"]))');
      expect(css).toContain(
        selector.replace(
          ':root:where(:not([data-theme="light"]))',
          ':root:where([data-theme="dark"])',
        ),
      );
    }
  }
});
