import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  captureBrowser,
  chromiumPath,
  playwrightBrowser,
} from "../test-support/chromium.mjs";

/**
 * C-933: on macOS capture scripts use a browser Playwright installed
 * (chrome-headless-shell, Chrome for Testing, Chromium) before the system
 * Google Chrome, which leaves a 1.5 GB code_sign_clone copy whenever it is
 * killed. Linux keeps CHROMIUM_PATH or `chromium`.
 */
const SYSTEM = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});
function install(root: string, build: string, file: string) {
  const path = join(root, build, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  return path;
}

test("C-933: macOS prefers Playwright's newest browser, headless shell first, over the system Chrome", () => {
  dir = mkdtempSync(join(tmpdir(), "cg-c933-"));
  const shared = join(dir, "shared");
  const home = join(dir, "home");
  const cache = join(home, "Library/Caches/ms-playwright");
  const cft = install(
    shared,
    "chromium-1200",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
  expect(playwrightBrowser({ PLAYWRIGHT_BROWSERS_PATH: shared })).toBe(cft);
  install(
    cache,
    "chromium_headless_shell-1187",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
  );
  const shell = install(
    cache,
    "chromium_headless_shell-1200",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  );
  const env = { PLAYWRIGHT_BROWSERS_PATH: shared, HOME: home };
  expect(playwrightBrowser(env)).toBe(shell);
  expect(chromiumPath(env, "darwin")).toBe(shell);
  // CHROMIUM_PATH naming the system Chrome yields to Playwright's browser;
  // any other path, or no Playwright browser, keeps what was given.
  expect(chromiumPath({ ...env, CHROMIUM_PATH: SYSTEM }, "darwin")).toBe(shell);
  expect(captureBrowser(SYSTEM, env, "darwin")).toBe(shell);
  expect(captureBrowser(undefined, env, "darwin")).toBeUndefined();
  expect(captureBrowser(cft, env, "darwin")).toBe(cft);
  expect(captureBrowser(SYSTEM, { HOME: join(dir, "none") }, "darwin")).toBe(
    SYSTEM,
  );
  // Without one, the system Chrome if installed, else PATH.
  expect(chromiumPath({ HOME: join(dir, "none") }, "darwin")).toBe(
    existsSync(SYSTEM) ? SYSTEM : "chromium",
  );
});

test("C-933: Linux capture scripts keep CHROMIUM_PATH or chromium", () => {
  dir = mkdtempSync(join(tmpdir(), "cg-c933-"));
  const home = join(dir, "home");
  install(
    join(home, "Library/Caches/ms-playwright"),
    "chromium_headless_shell-1200",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  );
  expect(chromiumPath({ HOME: home }, "linux")).toBe("chromium");
  expect(chromiumPath({ HOME: home, CHROMIUM_PATH: "/opt/c" }, "linux")).toBe(
    "/opt/c",
  );
  expect(captureBrowser(SYSTEM, { HOME: home }, "linux")).toBe(SYSTEM);
});
