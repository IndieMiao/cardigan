// C-919 evidence: the execution view's pinned standing group before and after,
// in the ungrouped list, the employee-grouped list and the lanes, and the card
// page list (ungrouped and grouped) at the same width/theme.
// Synthetic fixtures only (C-314 execution data, page-skeleton cards).
// Usage: CHROMIUM_PATH=... C919_BASELINE_REF=<sha> \
//   node test-support/c919-capture.mjs <output-dir>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const output = resolve(process.argv[2] ?? "c919-evidence");
const baselineRef = process.env.C919_BASELINE_REF;
assert(baselineRef, "Set C919_BASELINE_REF to the clean baseline commit");
await mkdir(output, { recursive: true });
const webRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(webRoot, "../..");
const baselineFiles = new Map(
  [
    "apps/web/src/components/ExecutionContent.tsx",
    "apps/web/src/execution-display.ts",
    "apps/web/src/views/ExecutionPage.tsx",
  ].map((path) => [
    resolve(repoRoot, path),
    execFileSync("git", ["show", `${baselineRef}:${path}`], {
      cwd: repoRoot,
      encoding: "utf8",
    }),
  ]),
);
const entries = {
  "/__c919": "/test-support/c919-fixture.tsx",
  "/__skeleton": "/test-support/page-skeleton-fixture.tsx",
};
const serve = (before) =>
  createServer({
    root: webRoot,
    logLevel: "error",
    cacheDir: resolve(
      webRoot,
      `node_modules/.vite-c919-${before ? "before" : "after"}`,
    ),
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "c919-evidence",
        enforce: "pre",
        load(id) {
          return before ? baselineFiles.get(id.split("?")[0]) : undefined;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const path = req.url?.split("?")[0] ?? "";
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

// Group headings (table rows, narrow sections, lane titles), the first data
// row after each, and the page/table overflow.
const measure = `(() => {
  const box = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
  const font = e => { if (!e) return null; const s = getComputedStyle(e); return { fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight, color: s.color }; };
  const visible = e => e.checkVisibility();
  const headings = [...document.querySelectorAll('.table-group-heading, .execution-lane-heading')].filter(visible).map(h => {
    const label = h.querySelector('strong, .employee-label strong, [data-ui=badge], .table-group-label');
    const button = h.querySelector('button[aria-controls]');
    return { text: (label?.textContent ?? '').trim(), heading: box(h.closest('tr') ?? h), label: box(label), labelFont: font(label), button: box(button) };
  });
  const order = [...document.querySelectorAll('.execution-open, .table-group-heading [aria-controls], .execution-lane-heading')].filter(visible).map(e =>
    e.matches('.execution-open') ? e.textContent.trim() : '[' + (e.getAttribute('aria-label') ?? e.textContent).replace(/^(折叠|展开)|分组$/g, '').trim() + ']');
  const scroll = document.querySelector('.execution-table-scroll, .execution-lanes');
  return {
    pageScrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    innerScroll: scroll ? { scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth } : null,
    headings,
    order,
    firstRowHeight: box(document.querySelector('.execution-table tbody tr:has(.execution-open), .execution-card'))?.height ?? null,
  };
})()`;
const measureCards = `(() => {
  const box = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
  const font = e => { if (!e) return null; const s = getComputedStyle(e); return { fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight }; };
  const heading = document.querySelector('.card-table .table-group-heading');
  return {
    pageScrollWidth: document.documentElement.scrollWidth, innerWidth,
    heading: heading && { row: box(heading.closest('tr') ?? heading), font: font(heading), button: box(heading.querySelector('button')) },
    cell: font(document.querySelector('.card-table tbody td')),
  };
})()`;

const git = (...args) =>
  execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
const report = {
  fixture:
    "C-314 synthetic 8 Assignments / 4 Runs: standing A-4 (PM Ops), A-5 (host ops), A-8 (external PM front desk); A-6 released; page-skeleton cards (7). No production data.",
  baselineRef,
  head: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain") !== "",
  dpr: 1,
  viewportHeight: 900,
  fonts: "Inter / Noto Sans SC / JetBrains Mono variable (fontsource)",
  steps:
    "Each scene reloads with fixed display/sort preferences (view=all, sort=最近活动降序); no pointer or focus interaction.",
  cases: {},
};
const shots = {};
let browser;
const servers = [];
const scenes = {
  list: "mode=table&grouped=0",
  grouped: "mode=table&grouped=1",
  cards: "mode=cards&grouped=0",
};
try {
  browser = await chromium({
    args: ["--force-color-profile=srgb", "--disable-gpu"],
  });
  const { send, evaluate } = browser;
  report.browser = (await send("Browser.getVersion")).product;
  const until = async (expression) => {
    const deadline = Date.now() + 20000;
    while (!(await evaluate(expression))) {
      assert(Date.now() < deadline, expression);
      await delay(50);
    }
  };
  const settle = async (theme) => {
    await evaluate(
      `(() => { document.documentElement.dataset.theme = '${theme}'; return true; })()`,
    );
    await evaluate("document.fonts.ready.then(() => true)");
    await evaluate(
      "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))",
    );
    await delay(150);
  };
  const press = async (key, keyCode) => {
    for (const type of ["keyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: keyCode,
        ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
      });
    await delay(80);
  };
  const shoot = async (name, width, height) => {
    const { data } = await send("Page.captureScreenshot", {
      format: "png",
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    shots[name] = data;
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
  };
  for (const phase of ["before", "after"]) {
    const server = await serve(phase === "before");
    servers.push(server);
    await server.listen();
    const base = server.resolvedUrls.local[0];
    for (const width of [1440, 390]) {
      const height = 900;
      for (const theme of ["light", "dark"]) {
        await send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: width === 390,
        });
        await send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        for (const [scene, query] of Object.entries(scenes)) {
          await send("Page.navigate", { url: "about:blank" });
          await send("Page.navigate", {
            url: `${base}__c919?${query}#/p/p-1/execution?view=all`,
          });
          await until(
            "Boolean(document.querySelector('.execution-table tbody tr .execution-open, .execution-card .execution-open'))",
          );
          await settle(theme);
          const name = `execution-${scene}-${width}-${theme}-${phase}`;
          report.cases[name] = await evaluate(measure);
          await shoot(name, width, height);
        }
        if (phase === "after") {
          for (const scene of ["list", "grouped"]) {
            await send("Page.navigate", { url: "about:blank" });
            await send("Page.navigate", {
              url: `${base}__skeleton#/p/p-1/cards?view=list`,
            });
            await until(
              "Boolean(document.querySelector('.card-table tbody tr, .card-tile'))",
            );
            if (scene === "grouped") {
              await evaluate(
                "document.querySelector('.card-display-trigger').focus() || true",
              );
              await press("Enter", 13);
              await until(
                "!!document.querySelector('[role=menuitemcheckbox]')",
              );
              await evaluate(
                "(() => { const item = [...document.querySelectorAll('[role=menuitemcheckbox]')].find(e => e.textContent.includes('分组字段')); if (item.getAttribute('aria-checked') !== 'true') item.click(); return true; })()",
              );
              await press("Escape", 27);
              await until(
                "!!document.querySelector('.card-table .table-group-heading') && !document.querySelector('[role=menu]')",
              );
            }
            await settle(theme);
            const name = `cards-page-${scene}-${width}-${theme}`;
            report.cases[name] = await evaluate(measureCards);
            await shoot(name, width, height);
          }
        }
      }
    }
  }
  // Side-by-side sheets: before | after, and execution | card page.
  const pair = async (name, left, right, width) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width: width * 2 + 16,
      height: 900 + 28,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.navigate", { url: "about:blank" });
    await evaluate(`(() => {
      document.body.style.cssText = 'margin:0;display:flex;gap:16px;background:#888;font:12px monospace;color:#fff';
      for (const [label, data] of ${JSON.stringify([
        [left, shots[left]],
        [right, shots[right]],
      ])}) {
        const figure = document.createElement('div');
        figure.innerHTML = '<div style="height:28px;line-height:28px;padding-left:4px">' + label + '</div>';
        const img = new Image(); img.src = 'data:image/png;base64,' + data; img.style.display = 'block';
        figure.append(img); document.body.append(figure);
      }
      return Promise.all([...document.images].map(i => i.decode())).then(() => true);
    })()`);
    await shoot(name, width * 2 + 16, 900 + 28);
  };
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      for (const scene of Object.keys(scenes))
        await pair(
          `compare-${scene}-${width}-${theme}`,
          `execution-${scene}-${width}-${theme}-before`,
          `execution-${scene}-${width}-${theme}-after`,
          width,
        );
      for (const scene of ["list", "grouped"])
        await pair(
          `baseline-pair-${scene}-${width}-${theme}`,
          `execution-${scene}-${width}-${theme}-after`,
          `cards-page-${scene}-${width}-${theme}`,
          width,
        );
    }
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"])
      for (const scene of Object.keys(scenes)) {
        const after =
          report.cases[`execution-${scene}-${width}-${theme}-after`];
        assert.equal(after.pageScrollWidth, after.innerWidth, "no overflow");
        assert.deepEqual(
          after.order.slice(0, 4),
          ["[常驻]", "A-8", "A-4", "A-5"],
          `${scene} ${width} ${theme}: standing group on top`,
        );
      }
  report.screenshotSha256 = Object.fromEntries(
    await Promise.all(
      Object.keys(shots).map(async (name) => [
        name,
        createHash("sha256")
          .update(await readFile(resolve(output, `${name}.png`)))
          .digest("hex"),
      ]),
    ),
  );
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(output);
} finally {
  await browser?.close();
  for (const server of servers) await server.close();
}
