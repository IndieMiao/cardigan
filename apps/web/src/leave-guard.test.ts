// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { allowHash, hashChangeHeld, registerHashGuard } from "./leave-guard.js";

const change = (from: string, to: string) =>
  new HashChangeEvent("hashchange", {
    oldURL: `${window.location.origin}/${from}`,
    newURL: `${window.location.origin}/${to}`,
  });

afterEach(() => {
  window.location.hash = "";
});

test("C-885 hash guard: a held change restores the old address once for every listener", () => {
  window.history.replaceState(null, "", "/#/p/p-1/memory");
  const asked: string[] = [];
  const off = registerHashGuard((hash) => {
    asked.push(hash);
    return hash !== "#/p/p-1/memory?entry=a";
  });
  try {
    const away = change("#/p/p-1/memory?entry=a", "#/p/p-1/memory");
    expect(hashChangeHeld(away)).toBe(true);
    expect(window.location.hash).toBe("#/p/p-1/memory?entry=a");
    // A second route listener gets the same answer without asking again.
    expect(hashChangeHeld(away)).toBe(true);
    expect(asked).toEqual(["#/p/p-1/memory"]);
    // A route that keeps the draft passes.
    expect(
      hashChangeHeld(change("#/p/p-1/cards", "#/p/p-1/memory?entry=a")),
    ).toBe(false);
    // The app's own navigation after “放弃修改” passes once, encoded or not.
    allowHash("#/p/p-1/memory?q=色板");
    expect(
      hashChangeHeld(
        change("#/p/p-1/memory?entry=a", "#/p/p-1/memory?q=%E8%89%B2%E6%9D%BF"),
      ),
    ).toBe(false);
    expect(
      hashChangeHeld(
        change("#/p/p-1/memory?entry=a", "#/p/p-1/memory?q=%E8%89%B2%E6%9D%BF"),
      ),
    ).toBe(true);
    // Synthetic events without URLs are never held.
    expect(hashChangeHeld(new Event("hashchange"))).toBe(false);
  } finally {
    off();
  }
  expect(hashChangeHeld(change("#/p/p-1/memory?entry=a", "#/x"))).toBe(false);
});
