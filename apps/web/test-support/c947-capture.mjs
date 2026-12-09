// C-947: the “实验” tag on board cards and the card detail, and “按实验开需求”
// on a finished experiment, on synthetic data (c947-fixture.tsx: 7 work
// cards, one per status, plus experiment C-60 done and C-61 in progress).
// No server or database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C947_BASELINE_REF, default below; TS/TSX and CSS),
// `after` the working tree. 1440×1000 and 390×1000 × light/dark:
// - board-running-<stage>-*: the board, C-61's lane at the left edge;
// - board-done-<stage>-*: the board, C-60's lane (完成) at the left edge;
// - detail-<stage>-*: C-60's detail page (done);
// - detail-running-<stage>-*: C-61's detail page (in progress);
// - list-after-*: the card list, the baseline page for side by side;
// - after only: create-* (按实验开需求 → 新建需求, prefilled).
// compare-*: before | after; pair-*: the card list | the changed page, same
// width and theme.
// c947-measurements.json: tag, status, marker, header and button boxes, type,
// colours, dialog values and page scroll widths.
//
// node apps/web/test-support/c947-capture.mjs <new dir>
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
  process.env.C947_BASELINE_REF ?? "e1cd3e2ee7530429af041afe72dd39bf407b3ddf";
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
  data: "synthetic: 7 work cards (one per status) + builtin experiment C-60 (done; accepted report V-2, system patch attachment-7) and C-61 (in progress); story template",
  viewport: "1440×1000 / 390×1000, DPR 1",
  stages: [],
};
const shots = {};
const problems = [];

for (const stage of ["before", "after"]) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c947-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          if (!/\.(tsx?|css)$/.test(file)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c947")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c947",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c947-fixture.tsx"></script></body></html>`,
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
    const settle = async (lane) => {
      await run(async (id) => {
        document.activeElement?.blur?.();
        window.scrollTo(0, 0);
        for (const board of document.querySelectorAll(".board, .board-scroll"))
          board.scrollLeft = 0;
        if (id) {
          const tile = document.querySelector(`[data-card-id="${id}"]`);
          const column = tile?.closest(".board-column");
          for (const board of document.querySelectorAll(
            ".board, .board-scroll",
          ))
            if (column && board.scrollWidth > board.clientWidth)
              board.scrollLeft +=
                column.getBoundingClientRect().left -
                board.getBoundingClientRect().left;
        }
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      }, lane ?? null);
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
    const open = async (hash, ready, theme) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${base}__c947#/p/p-1/${hash}` });
      await until("!!document.querySelector('#root')");
      await run(() => localStorage.clear());
      await send("Page.reload", {});
      await until(ready);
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
            right: Math.round(r.right * 100) / 100,
            font: s.fontSize,
            line: s.lineHeight,
            weight: s.fontWeight,
            color: s.color,
            background: s.backgroundColor,
            radius: s.borderRadius,
            padding: `${s.paddingBlockStart} ${s.paddingInlineEnd} ${s.paddingBlockEnd} ${s.paddingInlineStart}`,
            text: el.textContent.trim().slice(0, 60),
          };
        };
        const tile = (id) => document.querySelector(`[data-card-id="${id}"]`);
        const tileParts = (id) => {
          const t = tile(id);
          if (!t) return null;
          const head = t.querySelector(".card-tile-head");
          return {
            tile: box(t),
            head: head && {
              ...box(head),
              scrollWidth: head.scrollWidth,
              clientWidth: head.clientWidth,
            },
            id: box(t.querySelector(".card-id")),
            status: box(t.querySelector("[data-card-status-tip]")),
            tag: box(t.querySelector("[data-template-tag]")),
            marker: box(t.querySelector(".template-marker")),
            markerInk: box(t.querySelector(".template-marker-ink")),
            badge: box(t.querySelector(".board-card-badge")),
          };
        };
        const row = document.querySelector('section[aria-label="卡片状态"]');
        const buttons = row
          ? [...row.querySelectorAll("button")]
              .filter((b) => b.getClientRects().length)
              .map((b) => ({
                name: b.getAttribute("aria-label") || b.textContent.trim(),
                ...box(b),
                disabled: b.disabled,
              }))
          : [];
        const dialog = document.querySelector("[role=dialog]");
        return {
          viewport: { width: innerWidth, height: innerHeight },
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          board: {
            "C-60": tileParts("C-60"),
            "C-61": tileParts("C-61"),
            "C-2": tileParts("C-2"),
          },
          detail: row && {
            row: box(row),
            status: box(row.querySelector(".status")),
            tag: box(row.querySelector("[data-template-tag]")),
            updated: box(
              [...row.querySelectorAll("span")].find((s) =>
                s.textContent.startsWith("更新于"),
              ),
            ),
            buttons,
            title: box(document.querySelector("h1")),
            marker: box(
              document.querySelector(".card-header .template-marker"),
            ),
          },
          dialog: dialog && {
            box: box(dialog),
            heading: box(dialog.querySelector("h2")),
            title: dialog.querySelector("input[name=title]")?.value,
            goal: dialog.querySelector("textarea[name=goal]")?.value,
            titleField: box(dialog.querySelector("input[name=title]")),
            goalField: box(dialog.querySelector("textarea[name=goal]")),
            buttons: [...dialog.querySelectorAll("button")]
              .filter((b) => b.getClientRects().length)
              .map((b) => ({
                name: b.getAttribute("aria-label") || b.textContent.trim(),
                ...box(b),
              })),
            scrollWidth: dialog.scrollWidth,
            clientWidth: dialog.clientWidth,
          },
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
    const keep = async (name, lane) => {
      await settle(lane);
      const metrics = await measure();
      if (metrics.pageOverflow) problems.push(`${name}: page scrolls sideways`);
      record.scenes[name] = metrics;
      await shot(`${name}.png`);
      return metrics;
    };
    const boardReady =
      "!!document.querySelector('.capacity-wide') && !!document.querySelector('[data-card-id=\"C-61\"]')";
    const detailReady =
      "!!document.querySelector('section[aria-label=\"卡片状态\"]')";
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const t = `${width}-${theme}`;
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
        await open("cards?view=board", boardReady, theme);
        const running = await keep(`board-running-${stage}-${t}`, "C-61");
        await keep(`board-done-${stage}-${t}`, "C-60");
        if (stage === "after") {
          assert.equal(running.board["C-61"]?.tag?.text, "实验");
          assert.equal(running.board["C-2"]?.tag, null);
          // Status and tag sit together at the right end, 8px apart.
          for (const id of ["C-61"]) {
            const { status, tag, marker } = running.board[id];
            assert.equal(Math.round(tag.x - status.right), 8, id);
            assert.equal(Math.round(marker.x - tag.right), 8, id);
          }
        } else assert.equal(running.board["C-61"]?.tag, null);
        await open("cards/C-60", detailReady, theme);
        const done = await keep(`detail-${stage}-${t}`);
        await open("cards/C-61", detailReady, theme);
        const progress = await keep(`detail-running-${stage}-${t}`);
        const adopt = (m) =>
          m.detail.buttons.some((b) => b.name === "按实验开需求");
        if (stage === "after") {
          assert.equal(done.detail.tag?.text, "实验");
          assert.equal(progress.detail.tag?.text, "实验");
          assert(adopt(done) && !adopt(progress));
        } else assert(!done.detail.tag && !adopt(done));
        if (stage === "before") continue;
        await open(
          "cards?view=list",
          "!!document.querySelector('.card-table, .card-records')",
          theme,
        );
        await keep(`list-after-${t}`);
        await open("cards/C-60", detailReady, theme);
        await run(() =>
          [...document.querySelectorAll("button")]
            .find((b) => b.textContent.trim() === "按实验开需求")
            .click(),
        );
        await until(
          "!!document.querySelector('[role=dialog] textarea[name=goal]') && !document.querySelector('[role=dialog] button[type=submit]').disabled",
        );
        const created = await keep(`create-${t}`);
        assert.equal(
          created.dialog.title,
          "采纳实验 C-60：用 WASM 解析补丁的可行性",
        );
        assert.match(created.dialog.goal, /补丁附件：attachment-7/u);
      }
    report.stages.push(record);
  } finally {
    await browser?.close();
    await server.close();
  }
}

const browser = await chromium({ args: ["--force-color-profile=srgb"] });
try {
  await browser.send("Page.navigate", { url: "about:blank" });
  await delay(300);
  const call = (fn, ...a) =>
    browser.evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
  report.diffs = {};
  const pairs = [];
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const t = `${width}-${theme}`;
      for (const page of [
        "board-running",
        "board-done",
        "detail",
        "detail-running",
      ])
        pairs.push([
          `compare-${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of ["detail-after", "create"])
        pairs.push([
          `pair-${page.replace("-after", "")}-${t}`,
          `list-after-${t}.png`,
          `${page}-${t}.png`,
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
      resolve(output, `${name}.png`),
      Buffer.from(out.image, "base64"),
    );
    console.log(`Captured ${name}.png (diff ${out.diff})`);
  }
} finally {
  await browser.close();
}
report.problems = problems;
await writeFile(
  resolve(output, "c947-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c947-measurements.json");
assert.deepEqual(problems, [], "layout problems");
