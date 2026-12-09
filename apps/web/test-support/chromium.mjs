import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SYSTEM_CHROME = "/Applications/Google Chrome.app";
const SYSTEM_CHROME_BINARY = `${SYSTEM_CHROME}/Contents/MacOS/Google Chrome`;
// Newest build first within each kind; headless shell before the full apps.
const MAC_BROWSERS = [
  [
    /^chromium_headless_shell-(\d+)$/u,
    [
      "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chrome-headless-shell-mac-x64/chrome-headless-shell",
    ],
  ],
  [
    /^chromium-(\d+)$/u,
    [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    ],
  ],
];

/**
 * C-933: a browser Playwright installed on macOS (chrome-headless-shell,
 * Chrome for Testing or Chromium) under `PLAYWRIGHT_BROWSERS_PATH` or the
 * account's `~/Library/Caches/ms-playwright`.
 */
export function playwrightBrowser(env = globalThis.process.env) {
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH,
    env.HOME && join(env.HOME, "Library/Caches/ms-playwright"),
  ].filter(Boolean);
  for (const [pattern, files] of MAC_BROWSERS)
    for (const root of roots) {
      let builds = [];
      try {
        builds = readdirSync(root)
          .map((name) => [name, pattern.exec(name)?.[1]])
          .filter(([, build]) => build !== undefined)
          .sort((a, b) => Number(b[1]) - Number(a[1]));
      } catch {
        continue;
      }
      for (const [name] of builds)
        for (const file of files)
          if (existsSync(join(root, name, file))) return join(root, name, file);
    }
  return undefined;
}

const systemChrome = (path) => {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {}
  return [path, real].some(
    (p) => p === SYSTEM_CHROME || p.startsWith(`${SYSTEM_CHROME}/`),
  );
};

/**
 * C-933: on macOS the system Google Chrome copies its whole app (about
 * 1.5 GB) into the account's temporary folders on every start and leaves the
 * copy when it is killed. When Playwright installed a browser, capture scripts
 * use it instead of the system Chrome, also when `CHROMIUM_PATH` names the
 * system Chrome; other paths and other systems are kept as given.
 */
export function captureBrowser(
  path,
  env = globalThis.process.env,
  os = globalThis.process.platform,
) {
  if (os !== "darwin" || !path || !systemChrome(path)) return path;
  return playwrightBrowser(env) ?? path;
}

/**
 * The browser `chromium()` starts: `CHROMIUM_PATH` (see `captureBrowser`),
 * else on macOS a Playwright browser, then the system Chrome, else
 * `chromium` from PATH.
 */
export function chromiumPath(
  env = globalThis.process.env,
  os = globalThis.process.platform,
) {
  if (env.CHROMIUM_PATH) return captureBrowser(env.CHROMIUM_PATH, env, os);
  if (os === "darwin")
    return (
      playwrightBrowser(env) ??
      (existsSync(SYSTEM_CHROME_BINARY) ? SYSTEM_CHROME_BINARY : "chromium")
    );
  return "chromium";
}

/** Minimal CDP pipe transport; requires a local Chromium, no browser dependency. */
export async function chromium({ args = [] } = {}) {
  const profile = await mkdtemp(join(tmpdir(), "cardigan-layout-"));
  const process = spawn(
    chromiumPath(),
    [
      "--headless",
      "--hide-scrollbars",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--remote-debugging-pipe",
      ...args,
      `--user-data-dir=${profile}`,
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const pending = new Map();
  let sequence = 0,
    buffer = "",
    sessionId;
  const errors = [];
  process.on("error", (error) => {
    for (const request of pending.values()) request.reject(error);
  });
  process.stdio[4].setEncoding("utf8");
  process.stdio[4].on("data", (data) => {
    buffer += data;
    while (buffer.includes("\0")) {
      const end = buffer.indexOf("\0");
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === "Runtime.exceptionThrown")
        errors.push(message.params);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error)
        request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    }
  });
  async function send(method, params = {}) {
    const id = ++sequence;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(
          () => reject(new Error(`CDP timeout: ${method}`)),
          30000,
        );
        process.stdio[3].write(
          `${JSON.stringify({ id, method, params, sessionId })}\0`,
        );
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  async function close() {
    if (
      process.pid &&
      process.exitCode === null &&
      process.signalCode === null
    ) {
      const exited = new Promise((resolve) => process.once("exit", resolve));
      process.kill("SIGTERM");
      const timer = setTimeout(() => process.kill("SIGKILL"), 2000);
      await exited;
      clearTimeout(timer);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  }
  try {
    const { targetId } = await send("Target.createTarget", {
      url: "about:blank",
    });
    ({ sessionId } = await send("Target.attachToTarget", {
      targetId,
      flatten: true,
    }));
    await send("Runtime.enable");
    await send("Page.enable");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    send,
    close,
    errors,
    async evaluate(expression) {
      const value = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (value.exceptionDetails)
        throw new Error(JSON.stringify(value.exceptionDetails));
      return value.result.value;
    },
  };
}
