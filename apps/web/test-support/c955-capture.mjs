// C-955: a design card's 设计结论 (chosen scheme and follow-ups) on its
// detail page, “按设计开实现卡”, the not-linked state after a failed
// follow-up write, and the board's “方案未定” icon, on synthetic data
// (c955-fixture.tsx: 7 work cards, one per status, plus design cards C-70
// done and undecided, C-71 done and decided, C-72 in review). No server or
// database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C955_BASELINE_REF, default below; TS/TSX and CSS),
// `after` the working tree. 1440×1000 and 390×1000 × light/dark:
// - board-done-<stage>-*: the board, C-70's lane (完成) at the left edge;
// - detail-<stage>-*: C-70's detail (scheme chosen, no implementation card);
// - detail-decided-<stage>-*: C-71's detail (implementation card, memory);
// - detail-review-<stage>-*: C-72's detail (in review, nothing chosen);
// - list-after-*: the card list, the baseline page for side by side;
// - after only: create-* (按设计开实现卡 → 新建卡片, prefilled) and
//   unlinked-* (the card was created, writing the follow-up failed).
// compare-*: before | after; pair-*: the card list | the changed page, same
// width and theme.
// c955-measurements.json: section, fact, link, button and badge boxes, type,
// colours, dialog values and page scroll widths.
//
// node apps/web/test-support/c955-capture.mjs <new dir>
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
  process.env.C955_BASELINE_REF ?? "76a8e21064a481d2e260f416c599e59bd19f8538";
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
  data: "synthetic: 7 work cards (one per status) + builtin design cards C-70 (done; scheme A needs code, no implementation card: 未定), C-71 (done; implementation card C-2 and a memory entry), C-72 (in review, nothing chosen); story, design and ui templates",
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
        name: "c955-fixture",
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
            if (!req.url?.startsWith("/__c955")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c955",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c955-fixture.tsx"></script></body></html>`,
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
    const open = async (hash, ready, theme, query = "") => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${base}__c955${query}#/p/p-1/${hash}`,
      });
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
          return {
            tile: box(t),
            badges: [...t.querySelectorAll(".board-card-badge")].map((b) => ({
              label: b.getAttribute("aria-label"),
              ...box(b),
              icon: box(b.querySelector("svg")),
            })),
            undecided: box(t.querySelector('[aria-label="方案未定"]')),
            undecidedIcon: box(t.querySelector('[aria-label="方案未定"] svg')),
            meta: box(t.querySelector(".board-card-meta")),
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
        const section = document.querySelector(
          'section[aria-label="设计结论"]',
        );
        const goal = document.querySelector('section[aria-label="目标"]');
        const dialog = document.querySelector("[role=dialog]");
        const value = (name) =>
          dialog?.querySelector(`[name=${name}]`)?.value ?? null;
        return {
          viewport: { width: innerWidth, height: innerHeight },
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          board: {
            "C-70": tileParts("C-70"),
            "C-71": tileParts("C-71"),
            "C-7": tileParts("C-7"),
          },
          detail: row && {
            row: box(row),
            buttons,
            goal: goal && {
              box: box(goal),
              heading: box(goal.querySelector("h2")),
            },
            design: section && {
              box: box(section),
              heading: box(section.querySelector("h2")),
              terms: [...section.querySelectorAll("dt")].map(box),
              values: [...section.querySelectorAll("dd")].map(box),
              groups: [...section.querySelectorAll("dd > span")].map(box),
              links: [...section.querySelectorAll("a.id-tag")].map((a) => ({
                href: a.getAttribute("href"),
                ...box(a),
              })),
              retry: box(
                [...section.querySelectorAll("button")].find(
                  (b) => b.textContent.trim() === "重试",
                ),
              ),
              scrollWidth: section.scrollWidth,
              clientWidth: section.clientWidth,
            },
            alert: box(document.querySelector('[role="alert"]')),
          },
          dialog: dialog && {
            box: box(dialog),
            heading: box(dialog.querySelector("h2")),
            template: dialog.querySelector("label button")?.textContent ?? null,
            title: value("title"),
            goal: value("goal"),
            save_timing: value("save_timing"),
            leave_behavior: value("leave_behavior"),
            failure_feedback: value("failure_feedback"),
            consistency: value("consistency"),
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
      "!!document.querySelector('.capacity-wide') && !!document.querySelector('[data-card-id=\"C-70\"]')";
    const detailReady =
      "!!document.querySelector('section[aria-label=\"卡片状态\"]')";
    const design = (m) => m.detail?.design;
    const offers = (m) =>
      m.detail.buttons.some((b) => b.name === "按设计开实现卡");
    const openDialog = async () => {
      await run(() =>
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent.trim() === "按设计开实现卡")
          .click(),
      );
      await until(
        "!!document.querySelector('[role=dialog] input[name=save_timing]') && !document.querySelector('[role=dialog] button[type=submit]').disabled",
      );
    };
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
        const board = await keep(`board-done-${stage}-${t}`, "C-70");
        await open("cards/C-70", detailReady, theme);
        const chosen = await keep(`detail-${stage}-${t}`);
        await open("cards/C-71", detailReady, theme);
        const decided = await keep(`detail-decided-${stage}-${t}`);
        await open("cards/C-72", detailReady, theme);
        const review = await keep(`detail-review-${stage}-${t}`);
        if (stage === "before") {
          assert.equal(board.board["C-70"]?.undecided, null);
          assert(!design(chosen) && !offers(chosen));
          continue;
        }
        assert(board.board["C-70"]?.undecided, "C-70 marked");
        assert.equal(board.board["C-71"]?.undecided, null);
        assert.equal(board.board["C-7"]?.undecided, null);
        assert.deepEqual(
          design(chosen).values.map((v) => v.text),
          ["筛选改成下拉菜单，清除放进菜单首行", "未定"],
        );
        assert(offers(chosen) && offers(decided) && !offers(review));
        assert.deepEqual(
          design(decided).links.map((l) => l.href),
          ["#/p/p-1/cards/C-2"],
        );
        assert.deepEqual(
          design(review).values.map((v) => v.text),
          ["—", "未定"],
        );
        await open(
          "cards?view=list",
          "!!document.querySelector('.card-table, .card-records')",
          theme,
        );
        await keep(`list-after-${t}`);
        await open("cards/C-70", detailReady, theme);
        await openDialog();
        const created = await keep(`create-${t}`);
        assert.equal(
          created.dialog.title,
          "实现设计 C-70：卡片页筛选的交互方案",
        );
        assert.match(created.dialog.goal, /选定方案：筛选改成下拉菜单/u);
        assert.match(
          created.dialog.goal,
          /设计稿附件：attachment-11、attachment-12/u,
        );
        assert.equal(created.dialog.save_timing, "选中即保存");
        // Writing the follow-up fails: the card stays, marked not linked.
        await open("cards/C-70", detailReady, theme, "?fail=1");
        await openDialog();
        await run(() => {
          const field = document.querySelector(
            "[role=dialog] textarea[name=criteria]",
          );
          Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value",
          ).set.call(field, "与设计稿一致");
          field.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector("[role=dialog] button[type=submit]").click();
        });
        await until(
          "!document.querySelector('[role=dialog]') && /未关联/.test(document.querySelector('section[aria-label=\"设计结论\"]')?.textContent ?? '')",
        );
        const unlinked = await keep(`unlinked-${t}`);
        assert(design(unlinked).retry, "retry shown");
        assert.match(unlinked.detail.alert?.text ?? "", /C-80 未关联到本卡/u);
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
        "board-done",
        "detail",
        "detail-decided",
        "detail-review",
      ])
        pairs.push([
          `compare-${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of [
        "detail-after",
        "detail-decided-after",
        "create",
        "unlinked",
      ])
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
  resolve(output, "c955-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c955-measurements.json");
assert.deepEqual(problems, [], "layout problems");
