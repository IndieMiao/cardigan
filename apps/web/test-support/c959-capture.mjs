// C-959: “提炼成规范” on the card detail and the draft confirmation in
// Needs You, on synthetic data (c959-fixture.tsx: 7 work cards, one per
// status, plus C-80 done with 提炼 #1 effective and #2 waiting for the
// owner, C-81 in review with 提炼 #1 returned; Needs You: one blocking
// decision and C-80 #2's UI draft with one image). No server or database.
//
// Runs twice with the page-skeleton browser flags: `before` loads the
// baseline commit's src/ (C959_BASELINE_REF, default below; TS/TSX and CSS),
// `after` the working tree. 1440×1000 and 390×1000 × light/dark:
// - detail-<stage>-*: C-2's detail (no distillation yet);
// - needs-<stage>-*: Needs You, 待拍板 tab, first row of each group open;
// - list-after-*: the card list, the baseline page for side by side;
// - after only: dialog-* (提炼成规范 dialog with a line typed),
//   progress-* (C-80: entry 提炼待你确认, overview #2 待你确认 / #1 已生效),
//   requested-* (C-81: 提炼整理中, 已退回), edit-* (修改文字 form),
//   return-* (退回重写 with a reason).
// compare-*: before | after; pair-*: the card list | the changed page, same
// width and theme.
// c959-measurements.json: buttons, section, facts, rows, dialog, type,
// colours and page scroll widths.
//
// node apps/web/test-support/c959-capture.mjs <new dir>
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
  process.env.C959_BASELINE_REF ?? "25b589c90887790b164397579afda3c34ed69bfb";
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
  data: "synthetic: 7 work cards (one per status) + C-80 (done; 提炼 #1 effective with MEM-9 and a doc commit, #2 UI draft waiting for the owner) + C-81 (in review; 提炼 #1 returned); Needs You: 1 blocking decision + 1 distillation draft with 1 SVG image; memory detail answered in-page",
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
        name: "c959-fixture",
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
            if (!req.url?.startsWith("/__c959")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c959",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c959-fixture.tsx"></script></body></html>`,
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
        url: `${base}__c959${query}#/p/p-1/${hash}`,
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
        const visible = (root, selector) =>
          root
            ? [...root.querySelectorAll(selector)].filter(
                (el) => el.getClientRects().length,
              )
            : [];
        const controls = (root) =>
          visible(root, "button, a.ui-button").map((b) => ({
            name: b.getAttribute("aria-label") || b.textContent.trim(),
            ...box(b),
            disabled: b.disabled === true,
          }));
        const row = document.querySelector('section[aria-label="卡片状态"]');
        const section = document.querySelector(
          'section[aria-label="提炼成规范"]',
        );
        const goal = document.querySelector('section[aria-label="目标"]');
        const dialog = document.querySelector("[role=dialog]");
        const rows = visible(document, "article[data-needs-row]").map((a) => ({
          label: a.getAttribute("aria-label"),
          box: box(a),
          title: box(a.querySelector("[data-needs-row-title]")),
          action: box(a.querySelector("[data-needs-row-action] button")),
          body: a.querySelector("[data-needs-row-body][data-open]")
            ? {
                facts: visible(a, "[data-needs-row-body] dt").map(box),
                values: visible(a, "[data-needs-row-body] dd").map(box),
                buttons: controls(
                  a.querySelector("[data-needs-row-body]"),
                ).filter((b) => !/^附件|^查看/u.test(b.name)),
                fields: visible(
                  a,
                  "[data-needs-row-body] input, [data-needs-row-body] textarea",
                ).map((f) => ({ ...box(f), value: f.value.slice(0, 40) })),
                images: visible(a, "[data-needs-row-body] img").map(box),
                sections: visible(a, "[data-needs-row-body] section h3").map(
                  box,
                ),
                scrollWidth: a.scrollWidth,
                clientWidth: a.clientWidth,
              }
            : null,
        }));
        return {
          viewport: { width: innerWidth, height: innerHeight },
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          detail: row && {
            row: box(row),
            buttons: controls(row),
            goal: goal && {
              box: box(goal),
              heading: box(goal.querySelector("h2")),
            },
            distillation: section && {
              box: box(section),
              heading: box(section.querySelector("h2")),
              terms: [...section.querySelectorAll("dt")].map(box),
              values: [...section.querySelectorAll("dd")].map(box),
              tags: [...section.querySelectorAll(".status")].map(box),
              links: [...section.querySelectorAll("a")].map((a) => ({
                href: a.getAttribute("href"),
                ...box(a),
              })),
              scrollWidth: section.scrollWidth,
              clientWidth: section.clientWidth,
            },
          },
          needs: rows.length
            ? {
                groups: visible(document, "section h2, section h3")
                  .filter((h) => /（\d+）$/u.test(h.textContent.trim()))
                  .map(box),
                rows,
                tab: box(
                  document.querySelector("[role=tab][aria-selected=true]"),
                ),
              }
            : null,
          dialog: dialog && {
            box: box(dialog),
            heading: box(dialog.querySelector("h2")),
            field: box(dialog.querySelector("textarea")),
            label: box(dialog.querySelector("label")),
            value: dialog.querySelector("textarea")?.value ?? null,
            buttons: controls(dialog),
            scrollWidth: dialog.scrollWidth,
            clientWidth: dialog.clientWidth,
          },
        };
      });
    const record = { stage, scenes: {} };
    const keep = async (name, focus) => {
      await settle();
      // Forms below the fold: bring them into the viewport.
      if (focus) {
        await run((s) => {
          document
            .querySelector(s)
            ?.scrollIntoView({ block: "end", inline: "nearest" });
        }, focus);
        await delay(250);
      }
      const metrics = await measure();
      if (metrics.pageOverflow) problems.push(`${name}: page scrolls sideways`);
      record.scenes[name] = metrics;
      await shot(`${name}.png`);
      return metrics;
    };
    const detailReady =
      "!!document.querySelector('section[aria-label=\"卡片状态\"] button')";
    const needsReady =
      "!!document.querySelector('[role=tabpanel]:not([hidden]) article[data-needs-row]')";
    const click = (text) =>
      run((t) => {
        const target = [...document.querySelectorAll("button")].find(
          (b) =>
            b.getClientRects().length &&
            (b.textContent.trim() === t || b.getAttribute("aria-label") === t),
        );
        if (!target) throw new Error(`no button ${t}`);
        target.click();
      }, text);
    const type = (selector, value) =>
      run(
        (s, v) => {
          const field = document.querySelector(s);
          const proto =
            field instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, "value").set.call(field, v);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        },
        selector,
        value,
      );
    const openRows = () =>
      run(() => {
        for (const group of document.querySelectorAll(
          "[role=tabpanel]:not([hidden]) section",
        )) {
          const toggle = group.querySelector(
            "[data-needs-row-toggle][aria-expanded=false]",
          );
          toggle?.click();
        }
      });
    const names = (m) => m.detail.buttons.map((b) => b.name);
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
        await open("cards/C-2", detailReady, theme);
        const plain = await keep(`detail-${stage}-${t}`);
        await open("needs-you", needsReady, theme);
        await openRows();
        await delay(300);
        const needs = await keep(`needs-${stage}-${t}`);
        if (stage === "before") {
          assert(!names(plain).includes("提炼成规范"));
          assert.deepEqual(
            needs.needs.rows.map((r) => r.label),
            ["拍板 Q-7"],
          );
          continue;
        }
        assert(names(plain).includes("提炼成规范"), "entry shown");
        assert.equal(plain.detail.distillation, null);
        assert.deepEqual(
          needs.needs.rows.map((r) => r.label),
          ["拍板 Q-7", "确认提炼 C-80 #2"],
        );
        await open(
          "cards?view=list",
          "!!document.querySelector('.card-table, .card-records')",
          theme,
        );
        await keep(`list-after-${t}`);
        await open("cards/C-2", detailReady, theme);
        await click("提炼成规范");
        await until("!!document.querySelector('[role=dialog] textarea')");
        await type("[role=dialog] textarea", "提炼成全 app 的提交样式");
        const dialog = await keep(`dialog-${t}`);
        assert.equal(dialog.dialog.value, "提炼成全 app 的提交样式");
        await open("cards/C-80", detailReady, theme);
        const progress = await keep(`progress-${t}`);
        assert(names(progress).includes("提炼 #2 待你确认，到 Needs You 处理"));
        assert(!names(progress).includes("提炼成规范"));
        assert.deepEqual(
          progress.detail.distillation.terms.map((d) => d.text),
          ["#2", "#1"],
        );
        assert.deepEqual(
          progress.detail.distillation.links.map((l) => l.href),
          ["#/p/p-1/needs-you", "#/p/p-1/memory?entry=ui%2Fboard-count"],
        );
        await open("cards/C-81", detailReady, theme);
        const requested = await keep(`requested-${t}`);
        assert(names(requested).includes("查看提炼 #1 进度：整理中"));
        await open("needs-you", needsReady, theme);
        await click("处理 提炼 C-80 #2");
        await delay(200);
        await click("修改文字");
        await until(
          "!!document.querySelector('article[aria-label=\"确认提炼 C-80 #2\"] input')",
        );
        await type(
          'article[aria-label="确认提炼 C-80 #2"] input',
          "提交类弹窗样式（底部按钮）",
        );
        const edit = await keep(
          `edit-${t}`,
          'article[aria-label="确认提炼 C-80 #2"] [data-needs-focus]',
        );
        assert(
          edit.needs.rows[1].body.buttons.some(
            (b) => b.name === "保存修改并确认",
          ),
        );
        await click("放弃修改");
        await click("退回重写");
        await type(
          'article[aria-label="确认提炼 C-80 #2"] textarea',
          "正例要写到页面和按钮文字",
        );
        const back = await keep(
          `return-${t}`,
          'article[aria-label="确认提炼 C-80 #2"] [data-needs-focus]',
        );
        assert(
          back.needs.rows[1].body.buttons.some(
            (b) => b.name === "退回 PM 重写" && !b.disabled,
          ),
        );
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
      for (const page of ["detail", "needs"])
        pairs.push([
          `compare-${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of [
        "detail-after",
        "needs-after",
        "dialog",
        "progress",
        "requested",
        "edit",
        "return",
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
  resolve(output, "c959-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c959-measurements.json");
assert.deepEqual(problems, [], "layout problems");
