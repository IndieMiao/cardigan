// C-939 evidence: the execution drawer with the 命令行 fold above 执行记录.
// Synthetic data only (c703-fixture.tsx for the execution page, A-213
// running with Run history; c695-fixture.tsx for the card detail drawer
// C-48, the baseline page). No backend, no production data.
//
// Runs `before` (the baseline commit's ExecutionDetail.tsx and
// ExecutionPage.tsx served by the same server) and `after` (working tree),
// 1440×1000 and 390×1000 × light/dark, with the page-skeleton browser flags:
// - <stage>-card-<w>-<theme>.png: card drawer C-48 (baseline page);
// - <stage>-drawer-<w>-<theme>.png / -full.png: A-213 drawer, fold closed;
// - <stage>-commands-<w>-<theme>-full.png: same with 命令行 opened;
// - compare-drawer-*: before | after (full); compare-card-*: card drawer |
//   after drawer, same width and theme.
// report.json: drawer section order with boxes, fold state, title type,
// Run record count, copy feedback, drawer/page scroll widths, pixel diffs.
//
// CHROMIUM_PATH=<chrome-headless-shell> C939_BASELINE_REF=<sha> \
//   node apps/web/test-support/c939-capture.mjs <new dir>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const outArg = process.argv[2];
assert(outArg, "Pass a new output directory");
const output = resolve(outArg);
const baselineRef = process.env.C939_BASELINE_REF;
assert(baselineRef, "Set C939_BASELINE_REF to the clean baseline commit");
const webRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(webRoot, "../..");
const changed = [
  "apps/web/src/components/ExecutionDetail.tsx",
  "apps/web/src/views/ExecutionPage.tsx",
];
const baselineFiles = new Map(
  changed.map((path) => [
    resolve(repoRoot, path),
    execFileSync("git", ["show", `${baselineRef}:${path}`], {
      cwd: repoRoot,
      encoding: "utf8",
    }),
  ]),
);
const entries = {
  "/__c703": "/test-support/c703-fixture.tsx",
  "/__c695": "/test-support/c695-fixture.tsx",
};
const serve = (before) =>
  createServer({
    root: webRoot,
    logLevel: "error",
    cacheDir: resolve(
      webRoot,
      `node_modules/.vite-c939-${before ? "before" : "after"}`,
    ),
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "c939-evidence",
        enforce: "pre",
        load(id) {
          return before ? baselineFiles.get(id.split("?")[0]) : undefined;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const path = req.url?.split(/[?#]/)[0] ?? "";
            const entry = entries[path];
            if (!entry) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                path,
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
  });

const report = { baseline: baselineRef, shots: [] };
let browser;
const servers = [];
try {
  await mkdir(output);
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
    ],
  });
  report.browser = await browser.send("Browser.getVersion");
  const { send, evaluate } = browser;
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression, ms = 20000) => {
    const end = Date.now() + ms;
    while (!(await evaluate(expression))) {
      assert(Date.now() < end, expression);
      await delay(25);
    }
  };
  const settle = async () => {
    await run(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    await delay(150);
  };
  const metrics = (width, height) =>
    send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    await writeFile(resolve(output, name), Buffer.from(data, "base64"));
  };
  const fullShot = async (width, name) => {
    const full = await run(() => {
      const d = document.querySelector(".drawer-content");
      const b = d.querySelector(".drawer-body");
      return Math.ceil(
        d.getBoundingClientRect().height - b.clientHeight + b.scrollHeight,
      );
    });
    await metrics(width, Math.max(full, 1000));
    await settle();
    await shot(name);
    await metrics(width, 1000);
    await settle();
  };
  const load = async (base, url, ready, theme) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", { url: `${base}${url}` });
    await until(ready);
    await evaluate("document.fonts.ready.then(() => true)");
    await run((t) => {
      document.documentElement.dataset.theme = t;
    }, theme);
    await settle();
  };
  const measure = () =>
    run(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          font: `${s.fontSize}/${s.lineHeight}`,
          weight: s.fontWeight,
        };
      };
      const d = document.querySelector(".drawer-content");
      const body = d?.querySelector(".drawer-body");
      const fold = [...(d?.querySelectorAll("button") ?? [])].find((b) =>
        b.textContent.startsWith("命令行"),
      );
      const sectionName = (el) =>
        (
          el.getAttribute("aria-label") ??
          el.querySelector(":scope > h2")?.textContent ??
          ""
        ).split("（")[0];
      const sections = [...(d?.querySelectorAll("section") ?? [])].filter(
        (el) => !el.parentElement.closest("section"),
      );
      const records = sections.find((el) => sectionName(el) === "执行记录");
      // Top-level sections in DOM order (the fold is a named section).
      const order = sections.map((el) => ({
        name: sectionName(el),
        ...box(el),
      }));
      return {
        description: d?.querySelector("[id$=description], p")?.textContent,
        order,
        fold: fold
          ? { expanded: fold.getAttribute("aria-expanded"), ...box(fold) }
          : null,
        recordsTitle: box(records?.querySelector("h2")),
        recordsCount: records?.querySelectorAll("[data-ui=detail-history] > li")
          .length,
        commands: [...(d?.querySelectorAll("ul[aria-label$=命令] > li") ?? [])]
          .length,
        feedback: [...document.querySelectorAll(".request-feedback")]
          .map((f) => f.textContent)
          .filter(Boolean),
        drawerScroll: body
          ? { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth }
          : null,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth,
      };
    });

  for (const before of [true, false]) {
    const server = await serve(before);
    servers.push(server);
    await server.listen();
    const base = server.resolvedUrls.local[0].replace(/\/$/, "");
    const label = before ? "before" : "after";
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const tag = `${width}-${theme}`;
        await metrics(width, 1000);
        await send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await load(
          base,
          "/__c695#/p/p-1/cards?view=list&card=C-48",
          "!!document.querySelector('.drawer-content .card-page-drawer')",
          theme,
        );
        await shot(`${label}-card-${tag}.png`);
        await fullShot(width, `${label}-card-${tag}-full.png`);
        await load(
          base,
          "/__c703#/p/p-1/execution?view=all",
          "!!document.querySelector('button[aria-label=\"查看 A-213 详情\"]')",
          theme,
        );
        await run(() => {
          const b = document.querySelector(
            'button[aria-label="查看 A-213 详情"]',
          );
          b.focus();
          b.click();
        });
        await until(
          "!!document.querySelector('.drawer-content [data-ui=detail-history] > li')",
        );
        await settle();
        await shot(`${label}-drawer-${tag}.png`);
        report.shots.push({
          name: `${label}-drawer-${tag}`,
          measure: await measure(),
        });
        await fullShot(width, `${label}-drawer-${tag}-full.png`);
        // Open the fold and copy one command (clipboard stubbed).
        await run(() => {
          [...document.querySelectorAll(".drawer-content button")]
            .find((b) => b.textContent.startsWith("命令行"))
            .click();
        });
        await until(
          "!!document.querySelector('.drawer-content ul[aria-label$=命令]')",
        );
        await run(() => {
          window.__copied = [];
          Object.defineProperty(navigator, "clipboard", {
            value: { writeText: async (t) => window.__copied.push(t) },
            configurable: true,
          });
          document
            .querySelector(
              ".drawer-content ul[aria-label$=命令] button[aria-label^=复制]",
            )
            .click();
        });
        await until("window.__copied.length === 1");
        await settle();
        report.shots.push({
          name: `${label}-commands-${tag}`,
          measure: await measure(),
          copied: await evaluate("window.__copied[0]"),
        });
        await fullShot(width, `${label}-commands-${tag}-full.png`);
      }
  }
  report.errors = browser.errors;

  // Side by side, same width and theme, with pixel differences.
  const call = (fn, ...a) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
  const png = async (name) =>
    (await readFile(resolve(output, name))).toString("base64");
  report.diffs = {};
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const tag = `${width}-${theme}`;
      for (const [name, left, right] of [
        [
          `compare-drawer-${tag}`,
          `before-drawer-${tag}-full.png`,
          `after-drawer-${tag}-full.png`,
        ],
        [
          `compare-commands-${tag}`,
          `before-commands-${tag}-full.png`,
          `after-commands-${tag}-full.png`,
        ],
        [
          `compare-card-${tag}`,
          `after-card-${tag}.png`,
          `after-drawer-${tag}.png`,
        ],
      ]) {
        const out = await call(
          async (a, b) => {
            const load = (src) =>
              new Promise((resolve, reject) => {
                const image = new Image();
                image.onload = () => resolve(image);
                image.onerror = reject;
                image.src = `data:image/png;base64,${src}`;
              });
            const [pa, pb] = await Promise.all([a, b].map(load));
            const pixels = (image, w, h) => {
              const c = document.createElement("canvas");
              c.width = w;
              c.height = h;
              const x = c.getContext("2d");
              x.drawImage(image, 0, 0);
              return x.getImageData(0, 0, w, h).data;
            };
            const w = Math.max(pa.width, pb.width);
            const h = Math.max(pa.height, pb.height);
            const x = pixels(pa, w, h);
            const y = pixels(pb, w, h);
            let diff = 0;
            for (let i = 0; i < x.length; i += 4)
              if (
                x[i] !== y[i] ||
                x[i + 1] !== y[i + 1] ||
                x[i + 2] !== y[i + 2] ||
                x[i + 3] !== y[i + 3]
              )
                diff++;
            const canvas = document.createElement("canvas");
            canvas.width = pa.width + pb.width + 16;
            canvas.height = h;
            const context = canvas.getContext("2d");
            context.fillStyle = "#808080";
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(pa, 0, 0);
            context.drawImage(pb, pa.width + 16, 0);
            return {
              diff,
              sizes: [
                [pa.width, pa.height],
                [pb.width, pb.height],
              ],
              image: canvas.toDataURL("image/png").slice(22),
            };
          },
          await png(left),
          await png(right),
        );
        await writeFile(
          resolve(output, `${name}.png`),
          Buffer.from(out.image, "base64"),
        );
        report.diffs[name] = { left, right, diff: out.diff, sizes: out.sizes };
      }
    }
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log("shots", report.shots.length, "errors", browser.errors.length);
} finally {
  await browser?.close();
  for (const server of servers) await server.close();
}
