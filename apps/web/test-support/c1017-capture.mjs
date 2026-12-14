// C-1017: the execution page's header capacity uses the same summary and
// popover as the cards page. Synthetic data (c1017-fixture.tsx: the owner's
// 4 Agent machines, 2 CI targets, 7 cards, 8 Assignments). No server or
// database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's copies of the changed files (C1017_BASELINE_REF), `after`
// the working tree. 1440×1000 and 390×1000 × light/dark:
// - cards-<stage>-*, execution-<stage>-*: popover closed;
// - cards-popover-<stage>-*, execution-popover-<stage>-*: opened by focus;
// - side-*: cards | execution (after, closed), side-popover-*: the same with
//   the popover open; execution-compare-*: execution before | after.
// c1017-measurements.json: header boxes, type, visible summary text, popover
// text and overflow. The after stage asserts the execution summary, its
// box and type, and the popover text equal the cards page's, the diagnostics
// status is unchanged and nothing overflows.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   [C1017_BASELINE_REF=<commit>] node apps/web/test-support/c1017-capture.mjs <new dir>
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
const baseline =
  process.env.C1017_BASELINE_REF ?? git("merge-base", "HEAD", "origin/main");
const changed = [
  "src/components/Capacity.tsx",
  "src/components/PageSummary.tsx",
  "src/components/layout/PageHeader.tsx",
  "src/views/ExecutionPage.tsx",
];
const old = new Map(
  changed.map((path) => [
    resolve(root, path),
    git("show", `${baseline}:apps/web/${path}`),
  ]),
);
await mkdir(output);
const report = {
  baseline: git("rev-parse", baseline),
  subject: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain") !== "",
  data: "synthetic: 4 Agent machines (cardigan-ci 7/8, local 4/4, mac-mini 6/6, steamdeck 1/1; queued 3), 2 CI targets (3/20), 7 cards, 8 Assignments",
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
        name: "c1017-fixture",
        enforce: "pre",
        load(id) {
          if (stage === "before") return old.get(id.split("?")[0]);
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c1017")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c1017",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1017-fixture.tsx"></script></body></html>`,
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
    const settle = () =>
      run(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
    const shot = async (name) => {
      await delay(250);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const open = async (path, ready) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${base}__c1017#/p/p-1/${path}` });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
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
        const status = document.querySelector(".capacity-status");
        const visible = [...(status?.children ?? [])].find(
          (el) => getComputedStyle(el).display !== "none",
        );
        const panel = document.querySelector(".capacity-tooltip");
        return {
          pageOverflow:
            document.documentElement.scrollWidth > innerWidth
              ? document.documentElement.scrollWidth
              : false,
          scrollWidth: document.documentElement.scrollWidth,
          title: box(document.querySelector(".page-title h1")),
          count: box(document.querySelector(".page-title .ui-page-count")),
          header: box(document.querySelector(".page-title")),
          diagnostics: document.querySelector(".page-title .ui-page-status")
            ? {
                text: document.querySelector(".page-title .ui-page-status")
                  .textContent,
                ...box(document.querySelector(".page-title .ui-page-status")),
              }
            : null,
          status: status && {
            ...box(status),
            label: status.getAttribute("aria-label"),
            visibleText: visible?.textContent,
            visibleClass: visible?.className,
            scrollWidth: status.scrollWidth,
            clientWidth: status.clientWidth,
          },
          panel: panel && {
            ...box(panel),
            text: panel.textContent,
            scrollWidth: panel.scrollWidth,
            clientWidth: panel.clientWidth,
            scrollHeight: panel.scrollHeight,
            clientHeight: panel.clientHeight,
          },
        };
      });
    const result = { stage, cases: [] };
    report.stages.push(result);
    const pages = {
      cards: [
        "cards?view=list",
        "!!document.querySelector('.card-table') && /Agent|A /.test(document.querySelector('.capacity-status')?.textContent ?? '')",
      ],
      execution: [
        "execution",
        "!!document.querySelector('.execution-page') && /\\d\\//.test(document.querySelector('.capacity-status')?.textContent ?? '') && !!document.querySelector('.page-title .ui-page-status')",
      ],
    };
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const suffix = `${width}-${theme}`;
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
        const metrics = { width, theme };
        for (const [page, [path, ready]] of Object.entries(pages)) {
          await open(path, ready);
          await settle();
          const closed = await measure();
          await shot(`${page}-${stage}-${suffix}.png`);
          await run(() => document.querySelector(".capacity-status").focus());
          await until("!!document.querySelector('.capacity-tooltip')");
          await settle();
          const opened = await measure();
          await shot(`${page}-popover-${stage}-${suffix}.png`);
          await run(() => document.activeElement?.blur());
          metrics[page] = { closed, popover: opened.panel };
          assert(!closed.pageOverflow, `${stage} ${page} ${suffix}: overflow`);
        }
        result.cases.push(metrics);
        if (stage === "after") {
          const { cards, execution } = metrics;
          for (const key of [
            "visibleText",
            "visibleClass",
            "label",
            "width",
            "height",
            "font",
            "line",
            "weight",
            "color",
          ])
            assert.equal(
              execution.closed.status[key],
              cards.closed.status[key],
              `${suffix}: summary ${key}`,
            );
          assert.equal(
            execution.popover.text,
            cards.popover.text,
            `${suffix}: popover text`,
          );
          assert.equal(execution.popover.width, cards.popover.width);
          assert.equal(execution.popover.height, cards.popover.height);
          const before = report.stages[0].cases.find(
            (c) => c.width === width && c.theme === theme,
          ).execution.closed;
          assert.equal(
            execution.closed.diagnostics.text,
            before.diagnostics.text,
            `${suffix}: diagnostics text`,
          );
          assert.deepEqual(
            execution.closed.title,
            before.title,
            `${suffix}: title`,
          );
        }
      }
    assert.deepEqual(browser.errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
}

// Pixel diffs and side-by-side images, drawn in Chromium.
const browser = await chromium();
try {
  const { evaluate } = browser;
  const call = (fn, ...a) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
  const pair = (a, b) =>
    call(
      async (a, b) => {
        const load = (src) =>
          new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = reject;
            image.src = `data:image/png;base64,${src}`;
          });
        const [pa, pb] = await Promise.all([a, b].map(load));
        const pixels = (image) => {
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d");
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height).data;
        };
        const x = pixels(pa),
          y = pixels(pb);
        let diff = 0;
        if (x.length === y.length)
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
      a,
      b,
    );
  report.diffs = {};
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}`;
      const diffs = {};
      for (const [name, a, b] of [
        ["side", "cards-after", "execution-after"],
        ["side-popover", "cards-popover-after", "execution-popover-after"],
        ["execution-compare", "execution-before", "execution-after"],
        ["cards-compare", "cards-before", "cards-after"],
      ]) {
        const out = await pair(
          shots[`${a}-${suffix}.png`],
          shots[`${b}-${suffix}.png`],
        );
        diffs[name] = out.diff;
        await writeFile(
          resolve(output, `${name}-${suffix}.png`),
          Buffer.from(out.image, "base64"),
        );
        console.log(`Captured ${name}-${suffix}.png (diff ${out.diff})`);
      }
      report.diffs[suffix] = diffs;
      assert.equal(diffs["cards-compare"], 0, `${suffix}: cards page changed`);
    }
} finally {
  await browser.close();
}
await writeFile(
  resolve(output, "c1017-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c1017-measurements.json");
