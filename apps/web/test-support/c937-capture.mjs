// C-937: the "!" (问题待回答) icon on story cards in the board, on synthetic
// data (c937-fixture.tsx: 7 work cards, one per status, plus 4 story cards:
// 3 open questions + 待拍板, 1 open question, all answered, no checklist).
// No server or database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C937_BASELINE_REF, default below; TS/TSX and CSS),
// `after` the working tree. 1440×1000 and 390×1000 × light/dark:
// - board-<stage>-*: the board, scrolled to the left edge;
// - grouped-<stage>-*: the list grouped by status (unchanged by C-937);
// - compare-board-* / compare-grouped-*: before | after side by side;
// - after only: tooltip-1440-<theme> (keyboard focus on the icon).
// c937-measurements.json: icon, reason icon and corner tag boxes, type,
// colours and page scroll widths; the after stage asserts which cards carry
// the icon and its label, and no page overflow.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   node apps/web/test-support/c937-capture.mjs <new dir>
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
  process.env.C937_BASELINE_REF ?? "dda089bb7153aa00efa357c501cbd585494ec174";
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
  data: "synthetic: 7 work cards (one per status) + 4 story cards (C-8: 3 open questions + 待拍板; C-9: 1 open question; C-10: all answered; C-11: no checklist)",
  viewport: "1440×1000 / 390×1000, DPR 1",
  stages: [],
};
const shots = {};

for (const stage of ["before", "after"]) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c937-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          // C-937 also adds a CSS-module rule, so CSS comes from the baseline too.
          if (!/\.(tsx?|css)$/.test(file)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c937")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c937",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c937-fixture.tsx"></script></body></html>`,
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
        if (Date.now() >= end)
          assert.fail(
            `${stage}: ${expression}\n${await evaluate("document.body.innerText.slice(0, 600)")}`,
          );
        await delay(50);
      }
    };
    const settle = async (preserveFocus = false) => {
      await run(async (keep) => {
        if (!keep) document.activeElement?.blur();
        window.scrollTo(0, 0);
        for (const board of document.querySelectorAll(".board"))
          board.scrollLeft = 0;
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      }, preserveFocus);
      await delay(250);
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
    const open = async (view, grouping, theme, reason = false) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${base}__c937#/p/p-1/cards?view=${view}`,
      });
      await until("!!document.querySelector('#root')");
      await run(
        (grouped, withReason) => {
          localStorage.clear();
          if (grouped)
            localStorage.setItem("cardigan.cards.grouping.p-1", "status");
          // 显示 → 原因 (off by default) puts the circled-i reason icon beside
          // the new icon for comparison.
          if (withReason)
            localStorage.setItem(
              "cardigan.cards.display",
              JSON.stringify({ reason: true }),
            );
        },
        grouping,
        reason,
      );
      await send("Page.reload", {});
      await until(
        "!!document.querySelector('.capacity-wide') && !!document.querySelector('.board-card, .card-table')",
      );
      await evaluate("document.fonts.ready.then(() => true)");
      await run((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
    };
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
            font: s.fontSize,
            line: s.lineHeight,
            weight: s.fontWeight,
            color: s.color,
          };
        };
        const tile = (id) => document.querySelector(`[data-card-id="${id}"]`);
        const icon = (id) =>
          tile(id)?.querySelector('[aria-label$="个问题待回答"]') ?? null;
        const svg = (el) => box(el?.querySelector("svg"));
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
          icons: Object.fromEntries(
            ["C-8", "C-9", "C-10", "C-11", "C-2"].map((id) => [
              id,
              icon(id)?.getAttribute("aria-label") ?? null,
            ]),
          ),
          questionIcon: box(icon("C-8")),
          questionGlyph: svg(icon("C-8")),
          reasonIcon: box(tile("C-8")?.querySelector('[aria-label^="原因："]')),
          reasonGlyph: svg(
            tile("C-8")?.querySelector('[aria-label^="原因："]'),
          ),
          attachmentBadge: box(
            tile("C-2")?.querySelector('[aria-label^="附件："]'),
          ),
          decisionTag: box(tile("C-8")?.querySelector("[data-card-signal]")),
          storyCard: box(tile("C-8")),
          storyCardMeta: box(tile("C-8")?.querySelector(".board-card-meta")),
          plainStoryCardMeta: box(
            tile("C-11")?.querySelector(".board-card-meta"),
          ),
          toolbarControls: [
            ...document.querySelectorAll(
              ".ui-filter-row button, .ui-filter-row input",
            ),
          ]
            .filter((e) => e.getClientRects().length)
            .map((e) => ({
              label: e.getAttribute("aria-label") || e.textContent,
              height: Math.round(e.getBoundingClientRect().height * 100) / 100,
            })),
        };
      });
    const record = { stage, scenes: {} };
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
        for (const [mode, view, grouped] of [
          ["board", "board", false],
          ["grouped", "list", true],
        ]) {
          await open(view, grouped, theme);
          await settle();
          const metrics = await measure();
          assert(!metrics.pageOverflow, `${stage} ${mode}/${width}: overflow`);
          if (stage === "after" && mode === "board")
            assert.deepEqual(metrics.icons, {
              "C-8": "有 3 个问题待回答",
              "C-9": "有 1 个问题待回答",
              "C-10": null,
              "C-11": null,
              "C-2": null,
            });
          if (stage === "before" && mode === "board")
            assert.equal(metrics.icons["C-8"], null);
          record.scenes[`${mode}-${width}-${theme}`] = metrics;
          await shot(`${mode}-${stage}-${width}-${theme}.png`);
        }
        if (stage === "after" && width === 1440) {
          await open("board", false, theme);
          await settle();
          await run(() =>
            document
              .querySelector(
                '[data-card-id="C-8"] [aria-label$="个问题待回答"]',
              )
              .focus(),
          );
          await until(
            "document.querySelector('[role=tooltip]')?.textContent === '有 3 个问题待回答'",
          );
          await settle(true);
          record.scenes[`tooltip-1440-${theme}`] = await run(() => {
            const r = document
              .querySelector("[role=tooltip]")
              .closest(".ui-tooltip, [data-radix-popper-content-wrapper]")
              ?.getBoundingClientRect();
            return {
              text: document.querySelector("[role=tooltip]")?.textContent,
              box: r && { x: r.x, y: r.y, width: r.width, height: r.height },
            };
          });
          await shot(`tooltip-1440-${theme}.png`);
          await open("board", false, theme, true);
          await settle();
          const withReason = await measure();
          assert.ok(withReason.reasonGlyph && withReason.questionGlyph);
          record.scenes[`reason-1440-${theme}`] = withReason;
          await shot(`reason-1440-${theme}.png`);
        }
      }
    report.stages.push(record);
  } finally {
    await browser?.close();
    await server.close();
  }
}

// Side by side, same width and theme: before | after.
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
  for (const mode of ["board", "grouped"])
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const suffix = `${width}-${theme}`;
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
          shots[`${mode}-before-${suffix}.png`],
          shots[`${mode}-after-${suffix}.png`],
        );
        report.diffs[`${mode}-${suffix}`] = out.diff;
        await writeFile(
          resolve(output, `compare-${mode}-${suffix}.png`),
          Buffer.from(out.image, "base64"),
        );
        console.log(
          `Captured compare-${mode}-${suffix}.png (diff ${out.diff})`,
        );
      }
} finally {
  await browser.close();
  await server.close();
}
await writeFile(
  resolve(output, "c937-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c937-measurements.json");
