// C-869: the 需求 lane on the board and the 需求 group in the cards list, on
// synthetic data (c869-fixture.tsx: 7 work cards, one per status, plus 4
// story cards: 2 open, 1 done, 1 cancelled). No server or database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C869_BASELINE_REF, default below), `after` the
// working tree. 1440×1000 and 390×1000 × light/dark:
// - board-<stage>-*: the board, scrolled to the left edge;
// - grouped-<stage>-*: the list grouped by status (分组字段：状态);
// - compare-board-* / compare-grouped-*: before | after side by side;
// - after only: folded-1440-light (需求 lane folded by keyboard) and
//   status-filter-1440-light (状态 filter menu open in the list).
// c869-measurements.json: lane and badge boxes, type, colours, page and
// board scroll widths; the after stage asserts the lane order, the cards in
// the 需求 lane and no page overflow.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   node apps/web/test-support/c869-capture.mjs <new dir>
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
  process.env.C869_BASELINE_REF ?? "1d98b7d57e3ec271bf85814f85756fdd19f9845c";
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
  data: "synthetic: 7 work cards (one per status) + 4 story cards (in_progress 1/3, todo 0/0, done 2/2, cancelled 0/1)",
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
        name: "c869-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          // C-869 changes no stylesheet; only TS/TSX come from the baseline.
          if (!/\.tsx?$/.test(file)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c869")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c869",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c869-fixture.tsx"></script></body></html>`,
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
    const press = async (key, code, windowsVirtualKeyCode) => {
      for (const type of ["keyDown", "keyUp"])
        await send("Input.dispatchKeyEvent", {
          type,
          key,
          code,
          windowsVirtualKeyCode,
        });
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
    const open = async (view, grouping, theme) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${base}__c869#/p/p-1/cards?view=${view}`,
      });
      await until("!!document.querySelector('#root')");
      await run((grouped) => {
        localStorage.clear();
        if (grouped)
          localStorage.setItem("cardigan.cards.grouping.p-1", "status");
      }, grouping);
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
        const column = (name) =>
          document.querySelector(`.board-column[aria-label="${name}"]`);
        const lanes = [...document.querySelectorAll(".board-column")].map(
          (c) => ({
            lane: c.getAttribute("aria-label"),
            status: c.getAttribute("data-status"),
            collapsed: c.classList.contains("board-column-collapsed"),
            count: c.querySelector(".board-column-count")?.textContent ?? null,
            cards: [...c.querySelectorAll("[data-card-id]")].map((e) =>
              e.getAttribute("data-card-id"),
            ),
            box: box(c),
          }),
        );
        const board = document.querySelector(".board");
        const story = column("需求");
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
          boardScrollWidth: board?.scrollWidth ?? null,
          boardClientWidth: board?.clientWidth ?? null,
          lanes,
          storyHeading: box(
            story?.querySelector(".board-column-title .status"),
          ),
          progressHeading: box(
            column("进行中")?.querySelector(".board-column-title .status"),
          ),
          storyCount: box(story?.querySelector(".board-column-count")),
          progressCount: box(
            column("进行中")?.querySelector(".board-column-count"),
          ),
          storyFold: box(story?.querySelector(".column-toggle")),
          progressFold: box(column("进行中")?.querySelector(".column-toggle")),
          storyCard: box(story?.querySelector(".board-card")),
          progressCard: box(column("进行中")?.querySelector(".board-card")),
          storyCardTitle: box(story?.querySelector(".board-card .card-title")),
          storyBadge: box(document.querySelector('[aria-label^="子卡："]')),
          workBadge: box(document.querySelector('[aria-label^="进度："]')),
          laneTotal: box(story?.querySelector(".board-lane-total")),
          groups: [...document.querySelectorAll("tbody[aria-label]")].map(
            (g) => ({
              name: g.getAttribute("aria-label"),
              rows: g.querySelectorAll("tr").length,
              header: box(g.querySelector("tr")),
              headerText: box(g.querySelector("tr th, tr td")),
            }),
          ),
          storyProgressCell: box(
            [...document.querySelectorAll(".card-table td")].find((td) =>
              td.textContent?.startsWith("子卡 "),
            ),
          ),
          workProgressCell: box(
            [...document.querySelectorAll(".card-table td")].find((td) =>
              /^\d+\/\d+$/.test(td.textContent ?? ""),
            ),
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
          if (stage === "after" && mode === "board") {
            assert.equal(metrics.lanes[0]?.lane, "需求");
            assert.deepEqual(metrics.lanes[0]?.cards, ["C-9", "C-8"]);
            assert.equal(metrics.lanes[0]?.count, "2");
            const progress = metrics.lanes.find((l) => l.lane === "进行中");
            assert.deepEqual(progress?.cards, ["C-2"]);
            assert.equal(progress?.count, "1");
          }
          record.scenes[`${mode}-${width}-${theme}`] = metrics;
          await shot(`${mode}-${stage}-${width}-${theme}.png`);
        }
        if (stage === "after" && width === 1440 && theme === "light") {
          await open("board", false, theme);
          await settle();
          await run(() =>
            document.querySelector('[aria-label="折叠需求列"]').focus(),
          );
          await press("Enter", "Enter", 13);
          await until(
            "!!document.querySelector('[aria-label=\"展开需求列\"]')",
          );
          await settle();
          record.scenes["folded-1440-light"] = await measure();
          await shot("folded-1440-light.png");
          await open("list", false, theme);
          await run(() =>
            document.querySelector('[aria-label^="状态："]').focus(),
          );
          await press("Enter", "Enter", 13);
          await until(
            "!!document.querySelector('[role=checkbox], [role=menuitemcheckbox], [role=listbox]')",
          );
          await settle(true);
          await shot("status-filter-1440-light.png");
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
  resolve(output, "c869-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c869-measurements.json");
