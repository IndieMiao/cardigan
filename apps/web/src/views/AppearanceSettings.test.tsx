// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { fakeClient } from "../testing/fixtures.js";
import { setThemePreference, THEME_STORAGE_KEY } from "../theme-preference.js";
import { SettingsPage } from "./SettingsPage.js";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setThemePreference("system");
  window.history.replaceState(null, "", "/");
});

const pressed = () =>
  screen
    .getAllByRole("button")
    .filter((b) => b.closest('[data-ui="toggle-group"]'))
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => b.textContent);

test("外观 picks a theme that applies and saves at once, with follow-system as default", () => {
  render(<SettingsPage client={fakeClient()} projectId="p-1" />);
  const nav = screen.getByRole("button", { name: "外观", exact: true });
  fireEvent.click(nav);
  expect(nav.getAttribute("aria-current")).toBe("page");
  const panel = screen.getByRole("region", { name: "外观" });
  expect(panel.hidden).toBe(false);
  expect(screen.getByRole("toolbar", { name: "主题" })).toBeTruthy();
  expect(
    screen
      .getAllByRole("button")
      .filter((b) => b.closest('[data-ui="toggle-group"]'))
      .map((b) => b.textContent),
  ).toEqual(["跟随系统", "浅色", "深色"]);
  expect(pressed()).toEqual(["跟随系统"]);

  fireEvent.click(screen.getByRole("button", { name: "深色" }));
  expect(pressed()).toEqual(["深色"]);
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

  // Pressing the current choice again keeps it (one of three is always on).
  fireEvent.click(screen.getByRole("button", { name: "深色" }));
  expect(pressed()).toEqual(["深色"]);

  fireEvent.click(screen.getByRole("button", { name: "跟随系统" }));
  expect(pressed()).toEqual(["跟随系统"]);
  expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
});

test("the panel stays hidden on other tabs and follows a choice made elsewhere", () => {
  render(<SettingsPage client={fakeClient()} projectId="p-1" />);
  expect(screen.queryByRole("region", { name: "外观" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
  act(() => setThemePreference("light"));
  expect(pressed()).toEqual(["浅色"]);
});

test("a refused save still shows the picked theme without an error", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  render(<SettingsPage client={fakeClient()} projectId="p-1" />);
  fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "浅色" }));
  expect(pressed()).toEqual(["浅色"]);
  expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  expect(screen.queryByRole("alert")).toBeNull();
});
