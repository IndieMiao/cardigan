import { expect, test } from "vitest";
import {
  defaultProjectIcon,
  isProjectIcon,
  normalizeProjectIcon,
  PROJECT_DEFAULT_ICONS,
  projectIconViews,
} from "./project-icon.js";

test("C-1104: an icon is exactly one emoji, combined sequences included", () => {
  for (const icon of ["🦊", "⚡", "❤️", "👍🏽", "👨‍👩‍👧", "🏳️‍🌈", "🇨🇳", "1️⃣"])
    expect(normalizeProjectIcon(icon), icon).toEqual({ ok: true, value: icon });
  for (const icon of [
    "",
    " ",
    "a",
    "ab",
    "1",
    "#",
    "CDG",
    "🦊🐳",
    "🦊a",
    "🇨",
    "‍",
    "️",
    null,
    undefined,
    7,
    ["🦊"],
  ]) {
    const result = normalizeProjectIcon(icon);
    expect(result.ok, JSON.stringify(icon)).toBe(false);
    expect(result.ok === false && result.error).toMatchObject({
      code: "validation_failed",
      message: "项目图标须为单个 emoji",
    });
  }
});

test("C-1104: long, markup and control-character values cannot be stored", () => {
  for (const icon of [
    "🦊".repeat(1000),
    "a".repeat(10_000),
    "<img src=x onerror=alert(1)>",
    "\u202E🦊",
    "🦊\u200B",
    "🦊\u0000",
    "👨‍👨‍👨‍👨‍👨‍👨",
    "🦊\uFE0F\uFE0F",
  ])
    expect(normalizeProjectIcon(icon).ok, JSON.stringify(icon)).toBe(false);
});

test("C-1104: surrounding spaces are trimmed and a bare pictograph gets its emoji form", () => {
  expect(normalizeProjectIcon(" 🚀 ")).toEqual({ ok: true, value: "🚀" });
  expect(normalizeProjectIcon("❤")).toEqual({ ok: true, value: "❤️" });
  expect(isProjectIcon("❤")).toBe(false);
  expect(isProjectIcon("❤️")).toBe(true);
});

test("C-1104: the default list holds distinct valid emoji", () => {
  expect(new Set(PROJECT_DEFAULT_ICONS).size).toBe(
    PROJECT_DEFAULT_ICONS.length,
  );
  expect(PROJECT_DEFAULT_ICONS.length).toBeGreaterThanOrEqual(24);
  for (const icon of PROJECT_DEFAULT_ICONS)
    expect(isProjectIcon(icon), icon).toBe(true);
  expect(defaultProjectIcon(0)).toBe(PROJECT_DEFAULT_ICONS[0]);
  expect(defaultProjectIcon(PROJECT_DEFAULT_ICONS.length)).toBe(
    PROJECT_DEFAULT_ICONS[0],
  );
});

test("C-1104: projects without an icon take defaults in creation order, all different", () => {
  const projects = [
    "cardigan",
    "sensen-godot",
    "kestrel",
    "fnk-app",
    "fnk-collab",
    "atlas",
    "beacon",
  ].map((id) => ({ id, icon: null }));
  const views = projectIconViews(projects);
  const icons = projects.map((p) => views.get(p.id)?.icon);
  expect(new Set(icons).size).toBe(7);
  expect(icons).toEqual(PROJECT_DEFAULT_ICONS.slice(0, 7));
  expect([...views.values()].every((v) => v.icon_is_default)).toBe(true);
});

test("C-1104: a set icon wins and clearing it returns to the same default", () => {
  const base = [{ id: "a" }, { id: "b", icon: null as string | null }];
  const set = projectIconViews([
    base[0] as { id: string },
    { id: "b", icon: "🎮" },
  ]);
  expect(set.get("b")).toEqual({ icon: "🎮", icon_is_default: false });
  // Setting b leaves a's default alone.
  expect(set.get("a")).toEqual({
    icon: PROJECT_DEFAULT_ICONS[0],
    icon_is_default: true,
  });
  expect(projectIconViews(base).get("b")).toEqual({
    icon: PROJECT_DEFAULT_ICONS[1],
    icon_is_default: true,
  });
});
