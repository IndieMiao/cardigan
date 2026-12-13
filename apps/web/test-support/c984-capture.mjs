import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer, preview } from "vite";
import { chromium, chromiumPath } from "./chromium.mjs";

// C-984 evidence: the theme choice in 设置 → 外观. Synthetic fixtures only
// (page-skeleton-fixture: 7 cards; settings-fixture: one preference record);
// no backend, live data or e2e suite.
// Usage: node c984-capture.mjs <output-dir> [--before]
//   --before  only the system-theme scenes (run from a clean base checkout).
// Without --before it also needs a fresh `vite build` (dist/) for the first
// paint check, which runs the production shell under the server's CSP.
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c984");
const before = process.argv.includes("--before");
await mkdir(output, { recursive: true });
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");
// The fixture shells load theme.js in <head> and start the theme watcher, as
// index.html and main.tsx do; the base checkout has neither.
const shell = (fixture) =>
  `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1">${before ? "" : '<script src="/theme.js"></script>'}</head><body><div id="root"></div>${before ? "" : '<script type="module">import { watchThemePreference } from "/src/theme-preference.ts"; watchThemePreference();</script>'}<script type="module" src="/test-support/${fixture}-fixture.tsx"></script></body></html>`;
// Same font configuration as the page skeleton visual baseline.
process.env.FONTCONFIG_FILE ??= resolve(
  root,
  "test-support/page-skeleton-fonts.conf",
);
const server = await createServer({
  root,
  // fs.strict off: a base checkout may link node_modules (fonts) from another
  // worktree. Local evidence server only.
  server: { host: "127.0.0.1", port: 0, fs: { strict: false } },
  plugins: [
    {
      name: "c984-fixtures",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          const fixture = request.url?.startsWith("/__skeleton")
            ? "page-skeleton"
            : request.url?.startsWith("/__settings")
              ? "settings"
              : undefined;
          if (!fixture) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(request.url, shell(fixture)),
          );
        });
      },
    },
  ],
});
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const report = {
  commit: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain", "--", ".") !== "",
  mode: before ? "before" : "after",
  data: "page-skeleton-fixture (7 synthetic cards, 1 employee, 1 Agent + 1 CI capacity record, clock 2026-01-01T00:00Z); settings-fixture (1 synthetic preference record)",
  viewport:
    "1440×1000 / 390×1000, DPR 1, mobile=false, prefers-reduced-motion: reduce",
  fonts:
    "Inter Variable 5.3.0, Noto Sans SC Variable 5.3.1, JetBrains Mono Variable 5.3.0 (@fontsource-variable, lockfile)",
  images: {},
  measurements: {},
  equal: {},
  checks: {},
};
let browser;
let site;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium({
    args: [
      "--run-all-compositor-stages-before-draw",
      "--disable-new-content-rendering-timeout",
      "--disable-threaded-animation",
      "--disable-threaded-scrolling",
      "--disable-partial-raster",
      "--disable-gpu",
      "--disable-skia-runtime-opts",
      "--force-color-profile=srgb",
      "--num-raster-threads=1",
      "--disable-popup-blocking",
    ],
  });
  const { send, evaluate } = browser;
  report.browser = (await send("Browser.getVersion")).product;
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression) => {
    const deadline = Date.now() + 20000;
    while (!(await evaluate(expression))) {
      assert(Date.now() < deadline, `Timed out: ${expression}`);
      await delay(40);
    }
  };
  const settle = () =>
    run(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
    });
  const viewport = (width, height = 1000) =>
    send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const media = (scheme) =>
    send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: scheme },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
  const go = async (url) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", { url });
  };
  /** Stored choice for the next load (null: none, i.e. follow the system). */
  const store = async (theme) => {
    await go(`${base}__settings#/`);
    await until("document.readyState === 'complete'");
    await run((theme) => {
      if (theme) localStorage.setItem("cardigan.theme", theme);
      else localStorage.removeItem("cardigan.theme");
    }, theme);
  };
  const scenes = {
    board: {
      url: "__skeleton#/p/p-1/cards?view=board",
      ready:
        "!!document.querySelector('.capacity-wide') && !!document.querySelector('.board-card')",
    },
    detail: {
      url: "__skeleton#/p/p-1/cards/C-2",
      ready: "!!document.querySelector('.card-main')",
    },
    preferences: {
      url: "__settings#/p/p-1/settings",
      ready: "!!document.querySelector('#preferences [data-settings-row]')",
    },
    ...(before
      ? {}
      : {
          appearance: {
            url: "__settings#/p/p-1/settings?tab=appearance",
            ready:
              "!!document.querySelector('#appearance:not([hidden]) [data-ui=toggle-group]')",
          },
        }),
  };
  const measure = () =>
    run(() => {
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e);
        return {
          text: e.textContent.trim().slice(0, 24),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
          color: s.color,
          background: s.backgroundColor,
        };
      };
      const content = document.querySelector(
        "[data-settings-content]:not([hidden])",
      );
      const limit = content?.getBoundingClientRect();
      const toggles = [
        ...(content?.querySelectorAll("[data-ui=toggle-item]") ?? []),
      ];
      return {
        dataTheme: document.documentElement.getAttribute("data-theme"),
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        body: getComputedStyle(document.body).backgroundColor,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        pageTitle: box(document.querySelector(".ui-page-header h1")),
        toolbar: box(document.querySelector(".ui-page-toolbar")),
        navItem: box(
          document.querySelector("nav[aria-label='设置分栏'] button"),
        ),
        navCurrent: box(
          document.querySelector(
            "nav[aria-label='设置分栏'] [aria-current='page']",
          ),
        ),
        panel: box(content),
        panelTitle: box(content?.querySelector("h2")),
        groupTitle: box(content?.querySelector("h3")),
        row: box(content?.querySelector("[data-settings-row]")),
        rowLabel: box(content?.querySelector("[data-settings-row] span[id]")),
        toggleGroup: box(content?.querySelector("[data-ui=toggle-group]")),
        toggles: toggles.map((t) => ({
          ...box(t),
          pressed: t.getAttribute("aria-pressed"),
        })),
        outside: limit
          ? [...content.querySelectorAll("*")]
              .filter((e) => {
                if (e.closest("[hidden]")) return false;
                const r = e.getBoundingClientRect();
                return (
                  r.width > 0 &&
                  (r.right > limit.right + 0.5 || r.left < limit.left - 0.5)
                );
              })
              .slice(0, 8)
              .map(box)
          : [],
      };
    });
  const shots = {};
  const capture = async (name, scene) => {
    await go(`${base}${scene.url}`);
    await until(scene.ready);
    await settle();
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    const png = Buffer.from(data, "base64");
    await writeFile(resolve(output, `${name}.png`), png);
    report.images[`${name}.png`] = sha(png);
    report.measurements[name] = await measure();
    shots[name] = data;
    return sha(png);
  };
  const themes = before
    ? [
        ["system-light", "light", null],
        ["system-dark", "dark", null],
      ]
    : [
        ["system-light", "light", null],
        ["system-dark", "dark", null],
        // A manual choice against the opposite system theme.
        ["manual-light", "dark", "light"],
        ["manual-dark", "light", "dark"],
      ];
  for (const width of [1440, 390])
    for (const [label, scheme, stored] of themes) {
      await viewport(width);
      await media(scheme);
      await store(stored);
      for (const [scene, spec] of Object.entries(scenes))
        await capture(`${scene}-${width}-${label}`, spec);
    }
  if (!before) {
    // A manual theme paints exactly what the same system theme paints.
    for (const name of Object.keys(report.images))
      if (name.includes("-manual-")) {
        const twin = name.replace("-manual-", "-system-");
        report.equal[`${name} = ${twin}`] =
          report.images[name] === report.images[twin];
      }
    // Side by side with the card page (board) at the same width and theme.
    for (const width of [1440, 390])
      for (const label of ["manual-light", "manual-dark"]) {
        const gap = 16;
        await viewport(width * 2 + gap);
        await media("light");
        await send("Page.navigate", { url: "about:blank" });
        await until("location.href === 'about:blank'");
        await run(
          (left, right, gap, dark) => {
            document.body.style.cssText = `margin:0;display:flex;gap:${gap}px;background:${dark ? "#000" : "#888"}`;
            for (const data of [left, right]) {
              const img = document.createElement("img");
              img.src = `data:image/png;base64,${data}`;
              document.body.append(img);
            }
            return Promise.all(
              [...document.images].map((img) => img.decode()),
            ).then(() => true);
          },
          shots[`board-${width}-${label}`],
          shots[`appearance-${width}-${label}`],
          gap,
          label.endsWith("dark"),
        );
        const { data } = await send("Page.captureScreenshot", {
          format: "png",
          clip: { x: 0, y: 0, width: width * 2 + gap, height: 1000, scale: 1 },
        });
        const name = `side-by-side-board-appearance-${width}-${label}.png`;
        await writeFile(resolve(output, name), Buffer.from(data, "base64"));
        report.images[name] = sha(Buffer.from(data, "base64"));
      }

    // Choosing in 外观: applies at once, saves, keeps one choice pressed, and a
    // second tab of the same browser follows (storage event), then reloads alike.
    await viewport(1440);
    await media("light");
    await store(null);
    await go(`${base}${scenes.appearance.url}`);
    await until(scenes.appearance.ready);
    const state = () =>
      run(() => ({
        dataTheme: document.documentElement.getAttribute("data-theme"),
        stored: localStorage.getItem("cardigan.theme"),
        pressed: [...document.querySelectorAll("[data-ui=toggle-item]")]
          .filter((b) => b.getAttribute("aria-pressed") === "true")
          .map((b) => b.textContent),
        body: getComputedStyle(document.body).backgroundColor,
      }));
    const click = (label) =>
      run(
        (label) =>
          [...document.querySelectorAll("[data-ui=toggle-item]")]
            .find((b) => b.textContent === label)
            .click(),
        label,
      );
    const reload = async () => {
      await run(() => {
        window.__beforeReload = true;
        return true;
      });
      await send("Page.reload");
      await until(
        `!window.__beforeReload && document.readyState === "complete" && ${scenes.appearance.ready}`,
      );
      await settle();
    };
    const steps = [];
    steps.push({ step: "open (default)", ...(await state()) });
    await click("深色");
    await settle();
    steps.push({ step: "click 深色", ...(await state()) });
    await click("深色");
    await settle();
    steps.push({ step: "click 深色 again", ...(await state()) });
    // Keyboard: focus the pressed item, arrow to 浅色, Enter.
    await run(() =>
      document
        .querySelector("[data-ui=toggle-item][aria-pressed=true]")
        .focus(),
    );
    for (const [key, code, vk, text] of [
      ["ArrowLeft", "ArrowLeft", 37],
      ["Enter", "Enter", 13, "\r"],
    ]) {
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
        ...(text ? { text } : {}),
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code,
        windowsVirtualKeyCode: vk,
      });
      // Radix moves the roving focus in a timeout after the arrow key.
      await delay(50);
    }
    await settle();
    steps.push({
      step: "keyboard ArrowLeft + Enter",
      focused: await evaluate("document.activeElement.textContent"),
      ...(await state()),
    });
    // Second tab of the same browser.
    await run((url) => {
      window.secondTab = window.open(url, "_blank");
      return true;
    }, `${base}${scenes.appearance.url}`);
    await until(
      "!!window.secondTab?.document?.querySelector('#appearance:not([hidden]) [data-ui=toggle-group]')",
    );
    const second = () =>
      run(() => {
        const d = window.secondTab.document;
        return {
          dataTheme: d.documentElement.getAttribute("data-theme"),
          pressed: [...d.querySelectorAll("[data-ui=toggle-item]")]
            .filter((b) => b.getAttribute("aria-pressed") === "true")
            .map((b) => b.textContent),
        };
      });
    steps.push({
      step: "second tab opened",
      second: await second(),
      ...(await state()),
    });
    await run(() => {
      [...window.secondTab.document.querySelectorAll("[data-ui=toggle-item]")]
        .find((b) => b.textContent === "深色")
        .click();
      return true;
    });
    await delay(200);
    steps.push({
      step: "second tab clicks 深色; first tab without reload",
      second: await second(),
      ...(await state()),
    });
    await run(() => {
      window.secondTab.close();
      return true;
    });
    await reload();
    steps.push({ step: "first tab reload", ...(await state()) });
    await click("跟随系统");
    await settle();
    steps.push({ step: "click 跟随系统", ...(await state()) });
    // Storage refusing writes: the choice still shows, nothing is reported,
    // and the stored older choice is dropped so the next load follows the system.
    await run(() => localStorage.setItem("cardigan.theme", "light"));
    await reload();
    await run(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("quota", "QuotaExceededError");
      };
      return true;
    });
    await click("深色");
    await settle();
    steps.push({
      step: "setItem refused, click 深色",
      alerts: await evaluate(
        "document.querySelectorAll('[role=alert]').length",
      ),
      ...(await state()),
    });
    await reload();
    steps.push({ step: "reload after refused write", ...(await state()) });
    // System switch while following the system.
    await run(() => localStorage.removeItem("cardigan.theme"));
    await reload();
    steps.push({ step: "follow system, OS light", ...(await state()) });
    await media("dark");
    await settle();
    steps.push({ step: "OS switches to dark", ...(await state()) });
    await click("浅色");
    await settle();
    await media("light");
    await settle();
    await media("dark");
    await settle();
    steps.push({ step: "manual 浅色, OS toggles", ...(await state()) });
    await run(() => localStorage.removeItem("cardigan.theme"));
    report.checks.interaction = steps;

    // First paint of the production shell (dist/) under the server CSP: with a
    // stored dark choice on a light system, the first frame is already dark.
    assert(
      existsSync(resolve(root, "dist/index.html")),
      "Run vite build first",
    );
    site = await preview({
      root,
      preview: {
        host: "127.0.0.1",
        port: 0,
        headers: { "Content-Security-Policy": CSP },
      },
    });
    const shellUrl = site.resolvedUrls.local[0];
    await send("Network.enable");
    await media("light");
    const firstPaint = async (stored, blockThemeJs) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${shellUrl}theme.js` });
      await until("document.readyState === 'complete'");
      await run((stored) => {
        if (stored) localStorage.setItem("cardigan.theme", stored);
        else localStorage.removeItem("cardigan.theme");
      }, stored);
      await send("Network.setBlockedURLs", {
        urls: blockThemeJs ? ["*/theme.js"] : [],
      });
      const { identifier } = await send(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          // Runs before any page script: note when data-theme appears and
          // what the very first animation frame (before first paint) shows.
          source: `(() => {
            const log = (window.__c984 = { attribute: null, frames: [] });
            new MutationObserver(() => {
              if (log.attribute === null && document.documentElement.hasAttribute("data-theme"))
                log.attribute = { value: document.documentElement.getAttribute("data-theme"), bodyParsed: document.body !== null, at: performance.now() };
            }).observe(document, { attributes: true, subtree: true, attributeFilter: ["data-theme"] });
            const frame = () => {
              const body = document.body;
              log.frames.push({ at: performance.now(), theme: document.documentElement.getAttribute("data-theme"), body: body ? getComputedStyle(body).backgroundColor : null });
              if (log.frames.length < 3) requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
          })();`,
        },
      );
      await send("Page.navigate", { url: shellUrl });
      await until(
        "document.readyState === 'complete' && window.__c984.frames.length >= 3",
      );
      const result = await run(() => ({
        ...window.__c984,
        paint: performance
          .getEntriesByType("paint")
          .map((p) => ({ name: p.name, at: p.startTime })),
        final: {
          theme: document.documentElement.getAttribute("data-theme"),
          body: getComputedStyle(document.body).backgroundColor,
        },
      }));
      await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await send("Network.setBlockedURLs", { urls: [] });
      return { stored, blockThemeJs, ...result };
    };
    report.checks.firstPaint = [
      await firstPaint("dark", false),
      await firstPaint("light", false),
      await firstPaint(null, false),
      // Control: without theme.js only main.tsx sets data-theme, after the
      // body is parsed; whether a light frame shows first depends on timing.
      await firstPaint("dark", true),
    ];
    report.checks.cspErrors = browser.errors.length;
  }
} finally {
  await browser?.close();
  await site?.close();
  await server.close();
}

if (!before) {
  // Reopening the browser: one headless process stores the choice and exits,
  // a new process on the same profile loads the production shell.
  const profile = await mkdtemp(join(tmpdir(), "c984-profile-"));
  const site = await preview({
    root,
    preview: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        // The first process stores the choice the way 外观 does (same origin,
        // same key) and exits; the click itself is checked above.
        name: "c984-store",
        configurePreviewServer(server) {
          server.middlewares.use((request, response, next) => {
            if (!request.url?.startsWith("/__c984-store")) return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              '<!doctype html><html><body><script>localStorage.setItem("cardigan.theme", "dark"); document.body.dataset.stored = localStorage.getItem("cardigan.theme");</script></body></html>',
            );
          });
        },
      },
    ],
  });
  const url = site.resolvedUrls.local[0];
  const dump = (target) =>
    new Promise((done, fail) => {
      const child = spawn(
        chromiumPath(),
        [
          "--headless",
          "--no-sandbox",
          "--disable-gpu",
          `--user-data-dir=${profile}`,
          "--virtual-time-budget=5000",
          "--dump-dom",
          target,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
      });
      child.on("error", fail);
      child.on("exit", (code) => done({ code, out }));
    });
  try {
    const first = await dump(`${url}__c984-store`);
    const second = await dump(url);
    report.checks.reopen = {
      firstProcess: {
        exit: first.code,
        stored: /data-stored="dark"/.test(first.out),
      },
      secondProcess: {
        exit: second.code,
        dataThemeDark: /<html[^>]*data-theme="dark"/.test(second.out),
        htmlTag: second.out.match(/<html[^>]*>/)?.[0],
      },
    };
  } finally {
    await site.close();
    await rm(profile, { recursive: true, force: true });
  }
}
await writeFile(
  resolve(output, `c984-report-${before ? "before" : "after"}.json`),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(
  JSON.stringify(
    { equal: report.equal, checks: report.checks.reopen },
    null,
    2,
  ),
);
