// C-909: story-to-child lines on the board, on synthetic data
// (c909-fixture.tsx: 7 work cards, story C-8 with children C-12 done, C-13
// in progress, C-14 todo, C-15 review and dependencies C-12 → C-13 → C-14,
// C-13 → C-15; story C-9 without children). No server or database.
//
// Runs twice with the page-skeleton browser flags and reduced motion (no
// flowing dots, so frames are reproducible): `before` loads the baseline
// commit's src/ (C909_BASELINE_REF, default below; CSS too), `after` the
// working tree. 1440×1000 and 390×1000 × light/dark:
// - board-<stage>-*: plain board, nothing hovered;
// - board-hover-<stage>-*: plain board, mouse over story C-8;
// - board-filtered-<stage>-*: board narrowed to C-8 (parent=C-8), no hover;
// - after only: board-filtered-hover-after-* (mouse over C-13),
//   board-filtered-folded-after-1440-* (C-13's lane folded),
//   board-filtered-unfolded-after-1440-* (and unfolded again),
//   board-filtered-resized-after-1180-* (viewport narrowed to 1180),
//   board-filtered-scrolled-after-390-* (board panned one lane right);
// - compare-<scene>-*: before | after; compare-cards-*: the cards page
//   (plain board, before) | board narrowed to C-8 (after), same width/theme.
// c909-measurements.json: every drawn line (key, kind, start/end in page
// coordinates, which card or folded strip each end touches, stroke, dashes,
// marker, glow), related highlights, card title/meta type, toolbar control
// heights and page scroll width. Asserts: no page overflow; plain board
// pixels unchanged; before draws no story lines; after, every line end
// touches a visible card or folded strip (no dangling line), parent lines
// are dashed with no arrow or glow and touch the edges, dependency lines
// stay solid with an arrow 6px short of the edge. Design review V-3705:
// no story line runs within 2px of another for more than 10% of its length,
// none ends with another (except at one folded strip), none crosses a folded
// lane's icons or name, and on the narrowed board none crosses another card
// (`crosses`, `crossesLabels`, `overlaps` in the measurements).
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c909-capture.mjs <new dir>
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
  process.env.C909_BASELINE_REF ?? "0fe531b7ce13de59b1fe3f9519456da98778cebe";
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
  dirty: git("status", "--porcelain", "--", "src") !== "",
  data: "synthetic: 7 work cards (one per status) + story C-8 (in_progress, children C-12 done, C-13 in_progress, C-14 todo, C-15 review; C-12→C-13→C-14, C-13→C-15) + story C-9 (todo, no children)",
  viewport:
    "1440×1000 / 390×1000 (and 1180×1000 resize), DPR 1, prefers-reduced-motion: reduce",
  fonts:
    "Inter Variable, Noto Sans SC Variable, JetBrains Mono Variable (lockfile)",
  stages: [],
};
const shots = {};
const ARROW = 6;

for (const stage of ["before", "after"]) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c909-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c909")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c909",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c909-fixture.tsx"></script></body></html>`,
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
    const frames = async () => {
      await run(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
      await delay(250);
    };
    const mouse = (x, y) =>
      send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    const shot = async (name) => {
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const viewport = (width, theme) =>
      Promise.all([
        send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 1000,
          deviceScaleFactor: 1,
          mobile: false,
        }),
        send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        }),
      ]);
    const open = async (hash, theme) => {
      // Park the pointer off the board so nothing is hovered on load.
      await mouse(2, 2);
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", { url: `${base}__c909${hash}` });
      await until("!!document.querySelector('#root')");
      await run(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await send("Page.reload", {});
      await until(
        "!!document.querySelector('.capacity-wide') && !!document.querySelector('.board-card')",
      );
      await evaluate("document.fonts.ready.then(() => true)");
      await run((t) => {
        document.documentElement.dataset.theme = t;
        document.activeElement?.blur();
        window.scrollTo(0, 0);
        for (const board of document.querySelectorAll(".board"))
          board.scrollLeft = 0;
      }, theme);
      await frames();
    };
    const hover = async (id) => {
      const point = await run((cardId) => {
        const el = document.querySelector(
          `.board-card[data-card-id="${cardId}"] .card-title`,
        );
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: Math.round(r.left + 8),
          y: Math.round(r.top + r.height / 2),
        };
      }, id);
      assert(point, `no card ${id}`);
      await mouse(point.x, point.y);
      await frames();
    };
    const measure = () =>
      run((arrow) => {
        const round = (v) => Math.round(v * 100) / 100;
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return {
            x: round(r.x),
            y: round(r.y),
            width: round(r.width),
            height: round(r.height),
            font: s.fontSize,
            line: s.lineHeight,
          };
        };
        const clip = (a, b) => ({
          left: Math.max(a.left, b.left),
          right: Math.min(a.right, b.right),
          top: Math.max(a.top, b.top),
          bottom: Math.min(a.bottom, b.bottom),
        });
        const board = document.querySelector(".board");
        const view = board.getBoundingClientRect();
        // Line targets: visible parts of cards and the folded lanes' strips.
        const targets = [];
        for (const el of document.querySelectorAll(".board [data-card-id]")) {
          let r = clip(el.getBoundingClientRect(), view);
          const lane = el.closest(".board-lane-cards");
          if (lane) r = clip(r, lane.getBoundingClientRect());
          if (r.right - r.left >= 8 && r.bottom - r.top >= 8)
            targets.push({ id: el.dataset.cardId, ...r });
        }
        for (const strip of document.querySelectorAll(
          ".board-column-collapsed",
        )) {
          const toggle = strip.querySelector(".column-toggle");
          const count = strip.querySelector(".board-column-count");
          if (!toggle || !count) continue;
          const t = toggle.getBoundingClientRect(),
            c = count.getBoundingClientRect();
          targets.push({
            id: `strip:${strip.dataset.status}`,
            left: t.left,
            right: t.right,
            top: c.top,
            bottom: c.bottom,
            // Icons and the vertical lane name above the count.
            label: { left: t.left, right: t.right, top: t.top, bottom: c.top },
          });
        }
        const touching = (p, gap) =>
          targets
            .filter(
              (t) =>
                p.y >= t.top - 0.6 &&
                p.y <= t.bottom + 0.6 &&
                (Math.abs(p.x - t.left + gap) <= 0.6 ||
                  Math.abs(p.x - t.right - gap) <= 0.6),
            )
            .map((t) => t.id);
        const svg = document.querySelector("[data-board-dependencies]");
        const lines = [...(svg?.querySelectorAll("[data-edge]") ?? [])].map(
          (path) => {
            const key = path.getAttribute("data-edge");
            const parent = path.hasAttribute("data-parent");
            const m = path.getScreenCTM();
            const at = (l) => {
              const p = path.getPointAtLength(l);
              return {
                x: round(m.a * p.x + m.c * p.y + m.e),
                y: round(m.b * p.x + m.d * p.y + m.f),
              };
            };
            const length = path.getTotalLength();
            const start = at(0),
              end = at(length);
            const samples = Array.from({ length: 241 }, (_, n) =>
              at((length * n) / 240),
            );
            const [from, to] = key.split(parent ? "~" : ">");
            // Cards (other than its own two) and folded-lane labels the line
            // passes through, 2px inside their edges.
            const inside = (p, b) =>
              p.x > b.left + 2 &&
              p.x < b.right - 2 &&
              p.y > b.top + 2 &&
              p.y < b.bottom - 2;
            const crosses = targets
              .filter(
                (t) =>
                  !t.id.startsWith("strip:") &&
                  t.id !== from &&
                  t.id !== to &&
                  samples.some((p) => inside(p, t)),
              )
              .map((t) => t.id);
            const crossesLabels = targets
              .filter((t) => t.label && samples.some((p) => inside(p, t.label)))
              .map((t) => t.id);
            const s = getComputedStyle(path);
            return {
              key,
              kind: parent ? "parent" : "dependency",
              start,
              end,
              startOn: touching(start, 0),
              endOn: touching(end, parent ? 0 : arrow),
              crosses,
              crossesLabels,
              samples,
              stroke: s.stroke,
              strokeWidth: s.strokeWidth,
              dasharray: s.strokeDasharray,
              marker: path.getAttribute("marker-end"),
              glow: !!svg.querySelector(`[data-edge-glow="${key}"]`),
              dots: !!svg.querySelector(`[data-flow="${key}"]`),
            };
          },
        );
        // How much of each story line runs within 2px of another one.
        const near = (p, a, b) => {
          const dx = b.x - a.x,
            dy = b.y - a.y;
          const t = Math.max(
            0,
            Math.min(
              1,
              ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1),
            ),
          );
          return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
        };
        const parents = lines.filter((l) => l.kind === "parent");
        const overlaps = [];
        for (const a of parents)
          for (const b of parents) {
            if (a === b) continue;
            const shared = a.samples.filter((p) =>
              b.samples.some(
                (q, n) => n > 0 && near(p, b.samples[n - 1], q) <= 2,
              ),
            ).length;
            overlaps.push({
              line: a.key,
              other: b.key,
              share: round(shared / a.samples.length),
            });
          }
        for (const line of lines) delete line.samples;
        const story = document.querySelector('.board-card[data-card-id="C-8"]');
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
          boardScrollLeft: board.scrollLeft,
          cards: [...document.querySelectorAll(".board [data-card-id]")].map(
            (e) => e.getAttribute("data-card-id"),
          ),
          folded: [...document.querySelectorAll(".board-column-collapsed")].map(
            (e) => e.dataset.status,
          ),
          related: [
            ...document.querySelectorAll("[data-dependency-related]"),
          ].map((e) => e.getAttribute("data-card-id")),
          lines,
          overlaps,
          overlay: svg
            ? {
                pointerEvents: getComputedStyle(svg).pointerEvents,
                blend: getComputedStyle(svg).mixBlendMode,
                afterBoard: board.nextElementSibling === svg,
              }
            : null,
          storyCard: box(story),
          storyTitle: box(story?.querySelector(".card-title")),
          storyBadge: box(story?.querySelector(".board-card-badge")),
          laneTotal: box(document.querySelector(".board-lane-total")),
          pageTitle: box(document.querySelector("h1")),
          toolbarControls: [
            ...document.querySelectorAll(
              ".ui-filter-row button, .ui-filter-row input",
            ),
          ]
            .filter((e) => e.getClientRects().length)
            .map((e) => ({
              label: e.getAttribute("aria-label") || e.textContent,
              height: round(e.getBoundingClientRect().height),
            })),
        };
      }, ARROW);
    const check = (metrics, name) => {
      assert(!metrics.pageOverflow, `${name}: page overflow`);
      if (stage === "before") return;
      for (const line of metrics.lines) {
        const [from, to] = line.key.split(line.kind === "parent" ? "~" : ">");
        const ends = (list, id) =>
          list.includes(id) || list.some((t) => t.startsWith("strip:"));
        assert(
          ends(line.startOn, from) && ends(line.endOn, to),
          `${name}: ${line.key} does not join its cards ${JSON.stringify(line)}`,
        );
        if (line.kind === "parent") {
          // Design review V-3705: story lines run clear of other cards and
          // of the folded lanes' names.
          assert.deepEqual(
            line.crossesLabels,
            [],
            `${name}: ${line.key} label`,
          );
          if (name.startsWith("board-filtered"))
            assert.deepEqual(line.crosses, [], `${name}: ${line.key} crosses`);
          assert.notEqual(line.dasharray, "none", `${name}: ${line.key} solid`);
          assert.equal(line.marker, null, `${name}: ${line.key} arrow`);
          assert(!line.glow && !line.dots, `${name}: ${line.key} glow/dots`);
        } else {
          assert.equal(line.dasharray, "none", `${name}: ${line.key} dashed`);
          assert.match(line.marker ?? "", /^url\(#/, `${name}: ${line.key}`);
        }
      }
      if (stage === "after") {
        // Every story line keeps its own path and its own end.
        for (const o of metrics.overlaps)
          assert(o.share <= 0.1, `${name}: ${o.line} runs on ${o.other}`);
        const parents = metrics.lines.filter((l) => l.kind === "parent");
        for (const a of parents)
          for (const b of parents)
            if (a !== b && !a.endOn.some((t) => t.startsWith("strip:")))
              assert(
                Math.hypot(a.end.x - b.end.x, a.end.y - b.end.y) > 4,
                `${name}: ${a.key} and ${b.key} end together`,
              );
      }
    };
    const record = { stage, scenes: {} };
    const scene = async (name, file) => {
      const metrics = await measure();
      check(metrics, name);
      record.scenes[name] = metrics;
      await shot(file);
      return metrics;
    };
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const suffix = `${width}-${theme}`;
        await viewport(width, theme);
        await open("#/p/p-1/cards?view=board", theme);
        const plain = await scene(
          `board-${suffix}`,
          `board-${stage}-${suffix}.png`,
        );
        assert.equal(plain.lines.length, 0, `board-${suffix}: lines`);
        await hover("C-8");
        const hovered = await scene(
          `board-hover-${suffix}`,
          `board-hover-${stage}-${suffix}.png`,
        );
        if (stage === "after" && width === 1440)
          assert(
            hovered.lines.some((l) => l.kind === "parent"),
            `board-hover-${suffix}: no parent line`,
          );
        if (stage === "before")
          assert(!hovered.lines.some((l) => l.key.includes("~")));
        await open("#/p/p-1/cards?view=board&parent=C-8", theme);
        const filtered = await scene(
          `board-filtered-${suffix}`,
          `board-filtered-${stage}-${suffix}.png`,
        );
        if (stage === "before")
          assert.equal(filtered.lines.length, 0, "before: no story lines");
        else {
          assert.deepEqual(filtered.related, [], "no highlight unhovered");
          if (width === 1440) {
            assert(filtered.lines.some((l) => l.kind === "parent"));
            assert(filtered.lines.some((l) => l.kind === "dependency"));
          }
        }
        if (stage !== "after") continue;
        await hover("C-13");
        await scene(
          `board-filtered-hover-${suffix}`,
          `board-filtered-hover-after-${suffix}.png`,
        );
        await mouse(2, 2);
        await frames();
        if (width === 1440) {
          await run(() =>
            document
              .querySelector(
                '.board-column[data-status="in_progress"] .column-toggle',
              )
              ?.click(),
          );
          await frames();
          const folded = await scene(
            `board-filtered-folded-${suffix}`,
            `board-filtered-folded-after-${suffix}.png`,
          );
          assert(folded.folded.includes("in_progress"));
          assert(
            folded.lines.some(
              (l) =>
                l.key === "C-8~C-13" && l.endOn.includes("strip:in_progress"),
            ),
            "folded: C-8~C-13 to the strip",
          );
          await run(() =>
            document
              .querySelector(
                '.board-column-collapsed[data-status="in_progress"] .column-toggle',
              )
              ?.click(),
          );
          await frames();
          await mouse(2, 2);
          await frames();
          const unfolded = await scene(
            `board-filtered-unfolded-${suffix}`,
            `board-filtered-unfolded-after-${suffix}.png`,
          );
          assert(
            unfolded.lines.some(
              (l) => l.key === "C-8~C-13" && l.endOn.includes("C-13"),
            ),
            "unfolded: C-8~C-13 back on the card",
          );
          await viewport(1180, theme);
          await frames();
          await scene(
            `board-filtered-resized-1180-${theme}`,
            `board-filtered-resized-after-1180-${theme}.png`,
          );
          await viewport(width, theme);
        } else {
          await run(() => {
            const board = document.querySelector(".board");
            const second = board.querySelectorAll(".board-column")[1];
            board.scrollLeft =
              second.getBoundingClientRect().left -
              board.getBoundingClientRect().left;
          });
          await frames();
          await scene(
            `board-filtered-scrolled-${suffix}`,
            `board-filtered-scrolled-after-${suffix}.png`,
          );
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
      for (const mode of ["board", "board-hover", "board-filtered"])
        pairs.push([
          `${mode}-${suffix}`,
          `${mode}-before-${suffix}.png`,
          `${mode}-after-${suffix}.png`,
        ]);
      pairs.push([
        `cards-${suffix}`,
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
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"])
      assert.equal(
        report.diffs[`board-${width}-${theme}`],
        0,
        `plain board ${width}-${theme} changed`,
      );
} finally {
  await browser.close();
  await server.close();
}
await writeFile(
  resolve(output, "c909-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c909-measurements.json");
