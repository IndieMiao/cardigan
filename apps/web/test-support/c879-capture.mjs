// C-879: the story card's "only this story and its children" filter, on
// synthetic data (c879-fixture.tsx: 7 work cards, 4 story cards, C-8's three
// children). No server or database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C879_BASELINE_REF, default below; CSS too), `after`
// the working tree. 1440×1000 and 390×1000 × light/dark:
// - board-<stage>-*, list-<stage>-*, detail-<stage>-* (C-8's overview);
// - after only: board-filtered-*, list-filtered-* (parent=C-8);
// - compare-{board,list,detail}-*: before | after; compare-filtered-*:
//   cards page before | board filtered to C-8, same width and theme.
// c879-measurements.json: entry, tag and row boxes, type, toolbar control
// heights, page scroll width; the after stage asserts the filtered cards, and
// (`pointer`) that the entries and tag are hit by elementFromPoint at their
// centre and corners and that real mouse clicks set or clear the filter
// without opening a card.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   node apps/web/test-support/c879-capture.mjs <new dir>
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
  process.env.C879_BASELINE_REF ?? "150402e10c568c385867061b0cca3c791bdbab80";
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
  data: "synthetic: 7 work cards (one per status) + 4 story cards (in_progress 1/3, todo 0/0, done 2/2, cancelled 0/1) + C-8's 3 children (done, in_progress, todo)",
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
        name: "c879-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          // Every baseline source, CSS included; files C-879 added are absent
          // there and nothing imports them.
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c879")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c879",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c879-fixture.tsx"></script></body></html>`,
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
    const open = async (hash, theme) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${base}__c879${hash}` });
      await until("!!document.querySelector('#root')");
      await run(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await send("Page.reload", {});
      await until(
        hash.includes("/cards/")
          ? "!!document.querySelector('[aria-label=\"子卡进度\"] li')"
          : "!!document.querySelector('.capacity-wide') && !!document.querySelector('.board-card, .card-table')",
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
            right: Math.round(r.right * 100) / 100,
            font: s.fontSize,
            line: s.lineHeight,
            weight: s.fontWeight,
            color: s.color,
          };
        };
        const storyCard = document.querySelector(
          '.board-card[data-card-id="C-8"]',
        );
        const entry = (root) =>
          root?.querySelector(
            '[aria-label="只看 C-8 和子卡"], [aria-label="取消只看 C-8 和子卡"]',
          );
        const row = [...document.querySelectorAll(".card-table tr")].find(
          (tr) => tr.textContent?.includes("需求卡片的优化"),
        );
        const progressCell = row
          ? [...row.querySelectorAll("td")].find((td) =>
              td.textContent?.startsWith("子卡 "),
            )
          : undefined;
        const section = document.querySelector('[aria-label="子卡进度"]');
        const tag = document.querySelector('[aria-label^="清除筛选："]');
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
          cards: [...document.querySelectorAll("[data-card-id]")].map((e) =>
            e.getAttribute("data-card-id"),
          ),
          rows: [
            ...document.querySelectorAll(".card-table .card-table-title"),
          ].map((a) => a.textContent),
          storyCard: box(storyCard),
          storyMeta: box(storyCard?.querySelector(".board-card-meta")),
          storyBadge: box(storyCard?.querySelector('[aria-label^="子卡："]')),
          boardEntry: box(entry(storyCard)),
          boardEntryIcon: box(entry(storyCard)?.querySelector("svg")),
          boardEntryPressed:
            entry(storyCard)?.getAttribute("aria-pressed") ?? null,
          storyRow: box(row),
          progressCell: box(progressCell),
          listEntry: box(entry(progressCell)),
          detailHeading: box(section?.querySelector("h2")),
          detailEntry: box(entry(section)),
          detailEntryIcon: box(entry(section)?.querySelector("svg")),
          detailFirstChild: box(section?.querySelector("li")),
          tag: box(tag),
          tagText: tag?.textContent ?? null,
          tagIcon: box(tag?.querySelector("svg")),
          tagPrefix: box(tag?.querySelector(".ui-select-prefix")),
          toolbarControls: [
            ...document.querySelectorAll(
              ".ui-filter-row button, .ui-filter-row input",
            ),
          ]
            .filter((e) => e.getClientRects().length)
            .map((e) => ({
              label: e.getAttribute("aria-label") || e.textContent,
              x: Math.round(e.getBoundingClientRect().x * 100) / 100,
              y: Math.round(e.getBoundingClientRect().y * 100) / 100,
              height: Math.round(e.getBoundingClientRect().height * 100) / 100,
            })),
        };
      });
    const record = { stage, scenes: {}, pointer: {} };
    // C-879 review: the entries must take a real pointer, not the card link
    // under them. Hit-test the centre and four inner corners, then click the
    // centre with CDP mouse events and check where the route went.
    const entrySelector = {
      board: '.board-card[data-card-id="C-8"] [aria-label$="C-8 和子卡"]',
      "board-filtered":
        '.board-card[data-card-id="C-8"] [aria-label$="C-8 和子卡"]',
      list: '.card-table [aria-label$="C-8 和子卡"]',
      "list-filtered": '.card-table [aria-label$="C-8 和子卡"]',
      detail: '[aria-label="子卡进度"] [aria-label$="C-8 和子卡"]',
    };
    const hits = (selector) =>
      run((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        return [
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + 3, r.top + 3],
          [r.right - 3, r.top + 3],
          [r.left + 3, r.bottom - 3],
          [r.right - 3, r.bottom - 3],
        ].map(([x, y]) => {
          const hit = document.elementFromPoint(x, y);
          return {
            x: Math.round(x),
            y: Math.round(y),
            ok: !!hit && (hit === el || el.contains(hit)),
            hit: hit
              ? `${hit.tagName.toLowerCase()}${typeof hit.className === "string" && hit.className ? `.${hit.className.trim().split(/\s+/).join(".")}` : ""}`
              : null,
          };
        });
      }, selector);
    const click = async ([{ x, y }]) => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button: "left",
          clickCount: 1,
        });
    };
    const route = () =>
      run(() => ({
        hash: decodeURIComponent(location.hash),
        focus: document.activeElement?.getAttribute("aria-label") ?? null,
      }));
    const pointer = async (mode, key) => {
      const result = {};
      const entry = await hits(entrySelector[mode]);
      assert(entry, `${key}: entry missing`);
      assert(
        entry.every((p) => p.ok),
        `${key}: entry not hit ${JSON.stringify(entry)}`,
      );
      result.entry = entry;
      if (mode.endsWith("filtered")) {
        const tag = await hits('[aria-label="清除筛选：需求 C-8"]');
        assert(
          tag?.every((p) => p.ok),
          `${key}: tag not hit ${JSON.stringify(tag)}`,
        );
        result.tag = tag;
        await click(tag);
        await until("!location.hash.includes('parent=')");
        result.afterTagClick = await route();
        assert(!result.afterTagClick.hash.includes("card="), key);
        assert.equal(result.afterTagClick.focus, "类型：全部", key);
      } else {
        await click(entry);
        await until("location.hash.includes('parent=C-8')");
        result.afterEntryClick = await route();
        assert(!result.afterEntryClick.hash.includes("card="), key);
        if (mode !== "detail")
          assert.equal(
            result.afterEntryClick.focus,
            "取消只看 C-8 和子卡",
            key,
          );
      }
      record.pointer[key] = result;
    };
    const scenes = [
      ["board", "#/p/p-1/cards?view=board"],
      ["list", "#/p/p-1/cards?view=list"],
      ["detail", "#/p/p-1/cards/C-8"],
      ...(stage === "after"
        ? [
            ["board-filtered", "#/p/p-1/cards?view=board&parent=C-8"],
            ["list-filtered", "#/p/p-1/cards?view=list&parent=C-8"],
          ]
        : []),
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
        for (const [mode, hash] of scenes) {
          await open(hash, theme);
          await settle();
          const metrics = await measure();
          assert(!metrics.pageOverflow, `${stage} ${mode}/${width}: overflow`);
          if (stage === "after") {
            if (mode === "board-filtered")
              assert.deepEqual([...metrics.cards].sort(), [
                "C-12",
                "C-13",
                "C-14",
                "C-8",
              ]);
            if (mode === "list-filtered") assert.equal(metrics.rows.length, 4);
            if (mode.endsWith("filtered")) {
              assert.equal(metrics.tagText, "需求C-8");
              assert.equal(metrics.tag?.height, 28);
            }
            if (mode.startsWith("board")) {
              assert.equal(metrics.boardEntry?.height, 28);
              assert.equal(metrics.boardEntry?.width, 28);
            }
            if (mode === "detail")
              assert.equal(metrics.detailEntry?.height, 28);
          }
          record.scenes[`${mode}-${width}-${theme}`] = metrics;
          await shot(`${mode}-${stage}-${width}-${theme}.png`);
          if (stage === "after")
            await pointer(mode, `${mode}-${width}-${theme}`);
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
  const pairs = [];
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}`;
      for (const mode of ["board", "list", "detail"])
        pairs.push([
          `${mode}-${suffix}`,
          `${mode}-before-${suffix}.png`,
          `${mode}-after-${suffix}.png`,
        ]);
      pairs.push([
        `filtered-${suffix}`,
        `board-before-${suffix}.png`,
        `board-filtered-after-${suffix}.png`,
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
await writeFile(
  resolve(output, "c879-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c879-measurements.json");
