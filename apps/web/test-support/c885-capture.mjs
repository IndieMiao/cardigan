// C-885: the project memory page on synthetic data (c885-fixture.tsx: the
// page-skeleton's 7 cards; 11 memory entries in 4 key groups, 4 images, open,
// owner-stage and stale proposals, one entry past review). No server or
// database: the memory API is answered in the page by the domain-backed
// stand-in the tests use; reference images are generated SVGs.
//
// Page-skeleton browser flags, 1440×1000 and 390×1000 × light/dark:
// - cards-before-* (baseline commit's src/, C885_BASELINE_REF) and
//   cards-after-*: the cards list, whose sidebar gains the 记忆 entry;
// - overview-*, preview-* (设计总监 + 能力 art), preview-over-* (界面设计 +
//   标签 ui: over the launch budget), pending-* (owner proposal unfolded),
//   detail-*, edit-*, conflict-*, empty-* (search without a match);
// - compare-cards-*: before | after; compare-memory-*: cards list | memory
//   overview at the same width and theme.
// c885-measurements.json: header, toolbar, table, switch, button and drawer
// boxes and type, right-edge alignment, page scroll width.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   node apps/web/test-support/c885-capture.mjs <new dir>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const outArg = process.argv[2];
assert(outArg, "Pass a new output directory");
const output = resolve(outArg);
const baseline =
  process.env.C885_BASELINE_REF ?? "5f62c2e83f7c87a1332e8414db2b58d07f547ffa";
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const src = resolve(root, "src");
const fromBaseline = (path) => {
  try {
    return execFileSync("git", ["show", `${baseline}:apps/web/${path}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
};
await mkdir(output);
const report = {
  baseline,
  subject: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain") !== "",
  data: "synthetic: 7 cards (one per status); memory: 11 entries (art/ ×3, release/ ×2 incl. 1 fact, ui/ ×5 pinned for 界面设计 over the launch budget, 1 ungrouped retired), 4 images, 1 PM-stage proposal, 1 owner-stage proposal (images), 1 stale proposal, 1 entry past review_after",
  viewport: "1440×1000 / 390×1000, DPR 1",
  stages: [],
};
const shots = {};
const problems = [];
const COLORS = ["#6f8f72", "#c46a4a", "#8a8f9c", "#e9e2d0", "#4a6a8f"];
const svg = (id) => {
  const n = Number(id.replace(/\D/gu, "")) || 0;
  const a = COLORS[n % COLORS.length];
  const b = COLORS[(n + 2) % COLORS.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="320" height="200" fill="${b}"/><path d="M0 140 Q80 90 160 130 T320 110 V200 H0Z" fill="${a}"/><circle cx="250" cy="55" r="26" fill="#f4efe2"/></svg>`;
};

for (const stage of ["before", "after"]) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c885-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          // Baseline sources; files C-885 added are absent there and only
          // the fixture's memory stand-in imports them.
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const asset =
              /\/api\/projects\/p-1\/memory\/assets\/([^/?]+)/u.exec(
                req.url ?? "",
              );
            if (asset) {
              res.setHeader("Content-Type", "image/svg+xml");
              res.end(svg(asset[1]));
              return;
            }
            if (!req.url?.startsWith("/__c885")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c885",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c885-fixture.tsx"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
  });
  let browser;
  try {
    await server.listen();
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
    const { send, evaluate } = browser;
    report.browser = (await send("Browser.getVersion")).product;
    const base = server.resolvedUrls.local[0];
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const run = (fn, ...a) =>
      evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
    const until = async (expression) => {
      const end = Date.now() + 20000;
      while (!(await evaluate(expression))) {
        assert(Date.now() < end, expression);
        await delay(50);
      }
    };
    const settle = async () => {
      await run(async () => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        // Lazy images below the fold never load; wait at most 3 s for them.
        await Promise.all(
          [...document.images].map((img) =>
            img.complete
              ? null
              : Promise.race([
                  new Promise((r) => (img.onload = r)),
                  new Promise((r) => setTimeout(r, 3000)),
                ]),
          ),
        );
      });
      await delay(300);
    };
    const shot = async (name) => {
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const open = async (hash, theme, ready) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${base}__c885${hash}` });
      await until("!!document.querySelector('#root')");
      await run(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await send("Page.reload", {});
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
    };
    const clickText = (scope, text) =>
      run(
        (s, t) => {
          const host = document.querySelector(s) ?? document;
          const button = [...host.querySelectorAll("button")].find(
            (b) =>
              b.textContent?.trim() === t || b.getAttribute("aria-label") === t,
          );
          if (!button) return false;
          button.click();
          return true;
        },
        scope,
        text,
      );
    const measure = () =>
      run(() => {
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return {
            x: Math.round(r.x * 100) / 100,
            y: Math.round(r.y * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
            right: Math.round(r.right * 100) / 100,
            font: s.fontSize,
            line: s.lineHeight,
            weight: s.fontWeight,
          };
        };
        const main = document.querySelector("main .ui-workspace");
        const table = main?.querySelector("table");
        const drawer = document.querySelector('[role="dialog"]');
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
          title: box(main?.querySelector("h1")),
          count: box(main?.querySelector(".ui-page-count")),
          headerButton: box(
            main?.querySelector(
              ".ui-page-header button:not([aria-label*='容量'])",
            ),
          ),
          toolbarControls: [
            ...(main?.querySelectorAll(
              ".ui-filter-row button, .ui-filter-row input",
            ) ?? []),
          ]
            .filter((e) => e.getClientRects().length)
            .map((e) => ({
              label: e.getAttribute("aria-label") || e.textContent?.trim(),
              ...box(e),
            })),
          actions: box(main?.querySelector(".cards-page-actions")),
          viewSwitch: box(main?.querySelector(".view-switch")),
          content: box(table?.closest(".card-table-scroll")),
          tableHead: box(table?.querySelector("th")),
          tableCell: box(table?.querySelector("tbody tr:not(:first-child) td")),
          groupHeading: box(table?.querySelector(".table-group-heading")),
          needsGroup: box(main?.querySelector(".needs-group h2")),
          needsRowTitle: box(main?.querySelector("[data-needs-row-title]")),
          empty: box(main?.querySelector(".empty")),
          sidebarMemory: box(
            [...document.querySelectorAll(".nav-tools a")].find(
              (a) => a.textContent?.trim() === "记忆",
            ),
          ),
          // V-3669: the source row's 移除 keeps its width; the preview
          // budget block sits 12px apart and 12px above the table.
          sourceRemove: (() => {
            const b = drawer?.querySelector("[aria-label='移除来源 1']");
            return b
              ? {
                  ...box(b),
                  scrollWidth: b.scrollWidth,
                  rowRight: box(b.parentElement).right,
                  formRight: box(b.closest("form")).right,
                }
              : null;
          })(),
          budget: (() => {
            const block = main?.querySelector("[aria-label='注入预算']");
            if (!block) return null;
            const facts = block.querySelector("dl")?.getBoundingClientRect();
            const alert = block
              .querySelector("[role=alert]")
              ?.getBoundingClientRect();
            const tableTop = table?.getBoundingClientRect().top;
            const r = (n) => Math.round(n * 100) / 100;
            return {
              factsToAlert: alert && facts ? r(alert.top - facts.bottom) : null,
              blockToTable:
                tableTop === undefined
                  ? null
                  : r(tableTop - block.getBoundingClientRect().bottom),
            };
          })(),
          drawer: box(drawer),
          drawerTitle: box(drawer?.querySelector("h2")),
          drawerSection: box(drawer?.querySelector("section h3")),
          drawerBody: box(drawer?.querySelector("dd")),
          drawerButtons: [...(drawer?.querySelectorAll("button") ?? [])]
            .filter((e) => e.getClientRects().length)
            .slice(0, 6)
            .map((e) => ({ label: e.textContent?.trim(), ...box(e) })),
          drawerOverflow: drawer
            ? drawer.scrollWidth > drawer.clientWidth
            : null,
        };
      });
    const record = { stage, scenes: {} };
    const CARDS =
      "!!document.querySelector('.capacity-wide') && !!document.querySelector('.card-table tbody tr')";
    const TABLE =
      "!!document.querySelector('main [aria-label=\"记忆条目\"] tbody tr')";
    const PREVIEW =
      "!!document.querySelector('main [aria-label=\"角色预览\"] tbody tr')";
    const scenes =
      stage === "before"
        ? [["cards", "#/p/p-1/cards?view=list", CARDS]]
        : [
            ["cards", "#/p/p-1/cards?view=list", CARDS],
            ["overview", "#/p/p-1/memory", TABLE],
            [
              "preview",
              "#/p/p-1/memory?view=preview&role=design_director&capability=art",
              PREVIEW,
            ],
            [
              "preview-over",
              "#/p/p-1/memory?view=preview&role=ui_designer&tag=ui",
              `${PREVIEW} && !!document.querySelector('main [role=alert]')`,
            ],
            [
              "pending",
              "#/p/p-1/memory?view=pending",
              "!!document.querySelector('main [data-needs-row]')",
            ],
            [
              "detail",
              "#/p/p-1/memory?entry=art%2Foverall",
              "!!document.querySelector('[role=dialog] [aria-label=\"版本历史\"]')",
            ],
            [
              "edit",
              "#/p/p-1/memory?entry=art%2Fpalette",
              "!!document.querySelector('[role=dialog] [aria-label=\"版本历史\"]')",
            ],
            [
              "conflict",
              "#/p/p-1/memory?entry=art%2Fpalette",
              "!!document.querySelector('[role=dialog] [aria-label=\"版本历史\"]')",
            ],
            [
              "empty",
              "#/p/p-1/memory?q=%E6%B2%A1%E6%9C%89%E8%BF%99%E4%B8%AA",
              "!!document.querySelector('main .empty')",
            ],
          ];
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        await send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 1000,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        for (const [mode, hash, ready] of scenes) {
          await open(hash, theme, ready);
          if (mode === "pending") {
            assert(
              await clickText("main", "处理 art/overall r3"),
              "pending: 处理 art/overall r3",
            );
            await until(
              "!!document.querySelector('main [data-needs-row-body][data-open] [aria-label=\"参考图对比\"] img')",
            );
          }
          if (mode === "edit" || mode === "conflict") {
            assert(await clickText("[role=dialog]", "编辑"), `${mode}: 编辑`);
            await until("!!document.querySelector('[role=dialog] form')");
          }
          if (mode === "conflict") {
            await run(() => {
              const input = [
                ...document.querySelectorAll("[role=dialog] form label"),
              ]
                .find((l) => l.firstChild?.textContent === "标题")
                ?.querySelector("input");
              const set = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
              ).set;
              set.call(input, "整体色板");
              input.dispatchEvent(new Event("input", { bubbles: true }));
              window.c885Memory.edit({
                key: "art/palette",
                body: "主色 #6f8f72\n辅色 #e9e2d0\n强调 #c46a4a\n描边 #3d3a35",
                sources: [{ kind: "card_entry", ref: "C-7#1" }],
              });
            });
            assert(
              await clickText("[role=dialog]", "保存为新版本"),
              "conflict: save",
            );
            await until(
              "!!document.querySelector('[role=dialog] form section h3') && [...document.querySelectorAll('[role=dialog] button')].some(b => b.textContent.includes('上保存我的修改'))",
            );
          }
          await settle();
          const metrics = await measure();
          if (metrics.pageOverflow)
            problems.push(`${stage} ${mode}/${width}/${theme}: page overflow`);
          if (metrics.drawerOverflow)
            problems.push(
              `${stage} ${mode}/${width}/${theme}: drawer overflow`,
            );
          if (metrics.pageOverflow || metrics.drawerOverflow)
            metrics.wide = await run(() =>
              [...document.querySelectorAll("body *")]
                .filter((e) => e.getBoundingClientRect().right > innerWidth + 1)
                .slice(0, 8)
                .map((e) => ({
                  tag: e.tagName,
                  cls: String(e.className).slice(0, 60),
                  text: e.textContent?.slice(0, 40),
                  right: e.getBoundingClientRect().right,
                })),
            );
          record.scenes[`${mode}-${width}-${theme}`] = metrics;
          await shot(`${mode}-${stage}-${width}-${theme}.png`);
        }
      }
    report.stages.push(record);
  } finally {
    await browser?.close();
    await server.close();
  }
}

// Side by side, same width and theme.
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
});
const browser = await chromium({ args: ["--force-color-profile=srgb"] });
try {
  await server.listen();
  await browser.send("Page.navigate", { url: server.resolvedUrls.local[0] });
  await delay(500);
  const call = (fn, ...a) =>
    browser.evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
  report.diffs = {};
  const pairs = [];
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}`;
      pairs.push([
        `cards-${suffix}`,
        `cards-before-${suffix}.png`,
        `cards-after-${suffix}.png`,
      ]);
      pairs.push([
        `memory-${suffix}`,
        `cards-after-${suffix}.png`,
        `overview-after-${suffix}.png`,
      ]);
    }
  for (const [name, left, right] of pairs) {
    const out = await call(
      async (a, b) => {
        const load = (src) =>
          new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = reject;
            image.src = `data:image/png;base64,${src}`;
          });
        const pixels = (image) => {
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d");
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height).data;
        };
        const [pa, pb] = await Promise.all([a, b].map(load));
        const x = pixels(pa),
          y = pixels(pb);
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
        canvas.width = pa.width * 2 + 16;
        canvas.height = Math.max(pa.height, pb.height);
        const context = canvas.getContext("2d");
        context.fillStyle = "#808080";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(pa, 0, 0);
        context.drawImage(pb, pa.width + 16, 0);
        return { diff, image: canvas.toDataURL("image/png").slice(22) };
      },
      shots[left],
      shots[right],
    );
    report.diffs[name] = out.diff;
    await writeFile(
      resolve(output, `compare-${name}.png`),
      Buffer.from(out.image, "base64"),
    );
    console.log(`Captured compare-${name}.png (diff ${out.diff})`);
  }
} finally {
  await browser.close();
  await server.close();
}
report.problems = problems;
await writeFile(
  resolve(output, "c885-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c885-measurements.json");
assert.deepEqual(problems, [], "layout problems");
