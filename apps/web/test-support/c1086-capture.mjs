// C-1086: how done cards ended on the board and in the detail, on synthetic
// data (c1086-fixture.tsx: KES-C-106's four experiment versions, an adopted,
// a given-up and a running experiment, a merged and a reviewing dev card).
// No server or database. 1440×1000 and 390×1000 × light/dark:
// - board-*: the board, 完成 lane at the left edge, replaced versions folded;
// - board-open-*: the same with “已被取代 · 3 张” opened;
// - board-pending-*: the 实验 filter set to 实验待决定;
// - detail-pending-* / detail-abandoned-* / detail-adopted-* /
//   detail-superseded-*: C-113, C-122, C-120 and C-112's detail pages; the
//   ending tag must show in full and no status fact may wrap per word.
// c1086-measurements.json: tags, head rows and page scroll widths.
//
// node apps/web/test-support/c1086-capture.mjs <new dir>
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
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
await mkdir(output);
const report = {
  subject: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain") !== "",
  data: "synthetic: experiment series C-107→C-111→C-112→C-113, adopted C-120 (by C-121), abandoned C-122, running C-123, merged dev C-124, reviewing dev C-125",
  viewport: "1440×1000 / 390×1000, DPR 1",
  scenes: {},
};
const problems = [];

const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
  css: { devSourcemap: false },
  plugins: [
    {
      name: "c1086-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c1086")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c1086",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1086-fixture.tsx"></script></body></html>`,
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
          `${expression}\n${await evaluate("document.body.innerText.slice(0, 600)")}`,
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
        const column = document.querySelector(
          `.board-column[data-status="${id}"]`,
        );
        for (const board of document.querySelectorAll(".board, .board-scroll"))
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
  const open = async (hash, ready, theme) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", { url: `${base}__c1086#/p/p-1/${hash}` });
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
          width: Math.round(r.width * 100) / 100,
          right: Math.round(r.right * 100) / 100,
          font: s.fontSize,
          color: s.color,
          background: s.backgroundColor,
          text: el.textContent.trim().slice(0, 60),
        };
      };
      const tiles = Object.fromEntries(
        [...document.querySelectorAll(".board-card")]
          .filter((t) => t.checkVisibility())
          .map((t) => {
            const head = t.querySelector(".card-tile-head");
            return [
              t.getAttribute("data-card-id"),
              {
                tag: box(t.querySelector("[data-template-tag]")),
                headOverflow: head ? head.scrollWidth > head.clientWidth : null,
                folded: !!t.closest("details"),
              },
            ];
          }),
      );
      const row = document.querySelector('section[aria-label="卡片状态"]');
      return {
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
        fold: document.querySelector(".board-column[data-status=done] details")
          ? {
              summary: document
                .querySelector(".board-column[data-status=done] summary")
                .textContent.trim(),
              open: document.querySelector(
                ".board-column[data-status=done] details",
              ).open,
            }
          : null,
        tiles,
        detail: row && {
          tag: box(row.querySelector("[data-template-tag]")),
          // The ending shows in full and no fact breaks a word per line.
          tagTruncated: [
            ...row.querySelectorAll(
              "[data-template-tag], [data-template-tag] *",
            ),
          ].some((el) => el.scrollWidth > el.clientWidth),
          wrappedFacts: [...row.firstElementChild.children]
            .filter(
              (el) =>
                el.getBoundingClientRect().height >
                1.5 * parseFloat(getComputedStyle(row).lineHeight),
            )
            .map((el) => el.textContent.trim()),
          buttons: [...row.querySelectorAll("button")]
            .filter((b) => b.getClientRects().length)
            .map((b) => b.getAttribute("aria-label") || b.textContent.trim()),
          notice: !!document.querySelector(".card-superseded-notice"),
        },
        filter: document
          .querySelector('[aria-label^="实验："]')
          ?.getAttribute("aria-label"),
      };
    });
  const keep = async (name, lane) => {
    await settle(lane);
    const metrics = await measure();
    if (metrics.pageOverflow) problems.push(`${name}: page scrolls sideways`);
    for (const [id, tile] of Object.entries(metrics.tiles))
      if (tile.headOverflow) problems.push(`${name}: ${id} head row overflows`);
    if (metrics.detail?.tagTruncated)
      problems.push(`${name}: the ending tag is cut off`);
    if (metrics.detail?.wrappedFacts.length)
      problems.push(
        `${name}: ${metrics.detail.wrappedFacts.join(" / ")} wrap per word`,
      );
    report.scenes[name] = metrics;
    const { data } = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
    console.log(`Captured ${name}.png`);
    return metrics;
  };
  const boardReady = "!!document.querySelector('[data-card-id=\"C-113\"]')";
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
      const board = await keep(`board-${t}`, "done");
      assert.deepEqual(board.fold, { summary: "已被取代 · 3 张", open: false });
      assert.equal(board.tiles["C-113"]?.tag?.text, "实验·待你决定");
      assert.equal(board.tiles["C-120"]?.tag?.text, "实验·已采纳→C-121");
      assert.equal(board.tiles["C-122"]?.tag?.text, "实验·已放弃");
      assert.equal(board.tiles["C-124"]?.tag?.text, "已合并");
      assert.equal(board.tiles["C-123"]?.tag?.text, "实验");
      assert.equal(board.tiles["C-107"], undefined);
      await run(() => {
        document.querySelector(".board-column[data-status=done] details").open =
          true;
      });
      const opened = await keep(`board-open-${t}`, "done");
      assert.equal(opened.tiles["C-107"]?.tag?.text, "已被 C-111 取代");
      assert.equal(opened.tiles["C-112"]?.folded, true);
      await open("cards?view=board&experiment=pending", boardReady, theme);
      const pending = await keep(`board-pending-${t}`, "done");
      assert.deepEqual(Object.keys(pending.tiles), ["C-113"]);
      assert.equal(pending.filter, "实验：实验待决定");
      await open("cards/C-113", detailReady, theme);
      const detail = await keep(`detail-pending-${t}`);
      assert.equal(detail.detail.tag?.text, "实验·待你决定");
      assert(detail.detail.buttons.includes("放弃实验"));
      assert(detail.detail.buttons.includes("按实验开需求"));
      await open("cards/C-122", detailReady, theme);
      const abandoned = await keep(`detail-abandoned-${t}`);
      assert.equal(abandoned.detail.tag?.text, "实验·已放弃");
      assert(abandoned.detail.buttons.includes("撤销放弃"));
      await open("cards/C-120", detailReady, theme);
      const adopted = await keep(`detail-adopted-${t}`);
      assert.equal(adopted.detail.tag?.text, "实验·已采纳→C-121");
      assert(!adopted.detail.buttons.includes("按实验开需求"));
      await open("cards/C-112", detailReady, theme);
      const superseded = await keep(`detail-superseded-${t}`);
      assert.equal(superseded.detail.tag?.text, "已被 C-113 取代");
      assert.equal(superseded.detail.notice, false);
    }
} finally {
  await browser?.close();
  await server.close();
}
report.problems = problems;
await writeFile(
  resolve(output, "c1086-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(problems.length ? problems.join("\n") : "No layout problems");
assert.deepEqual(problems, []);
