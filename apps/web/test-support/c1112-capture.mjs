// C-1112: an experiment version's review in the card's “下一步” and a
// Needs You row, before and after: 改动 under 改了什么 (“改了 N 个文件”,
// the first 10 paths, 素材 by name, 展开全部) and “PM 推荐：…” with its
// reason. Synthetic data from c1112-fixture.tsx: Q-60 (C-60) changed 14
// files, 3 of them assets, PM recommends 采纳：从主线重做; Q-61 (C-61)
// changed no code, the system recommends 不采纳，结束实验. No server or
// database. Page-skeleton browser flags, 1440×1000 and 390×1000 ×
// light/dark, DPR 1.
//
// Both stages (before: the baseline commit's src/, C1112_BASELINE_REF):
//   list-*                 the card list (the baseline page);
//   card60-* card61-*      each card's “下一步”, viewport shot;
//   full-card60-* full-card61-*   the whole panel;
//   needs-*                Needs You, Q-60 opened with “处理”.
// After only: expanded-* (C-60 after 展开全部).
// compare-*: before | after of every panel, and the card list | the panel at
//   the same width and theme, with the differing pixels.
// c1112-measurements.json: boxes, type, the 改动 row, scroll widths.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c1112-capture.mjs <new dir>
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
  process.env.C1112_BASELINE_REF ?? "f2971e8a6d129b5a29ebd47568e271745ab382f0";
const stages = (process.env.C1112_STAGES ?? "before,after").split(",");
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
  data: "synthetic (C-287 conventions): Q-60 (C-60) experiment review, 14 changed files incl. 3 assets, PM recommends adopt_redo with a reason; Q-61 (C-61) experiment review without code changes, system recommends abandon; card list of those 2 cards; Needs You with the 2 decisions",
  viewport: "1440×1000 / 390×1000, DPR 1",
  shots: [],
};
const shots = {};
const problems = [];
const baselineProblems = [];
const cases = [
  ["card60", "C-60", "Q-60"],
  ["card61", "C-61", "Q-61"],
];

for (const stage of stages) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c1112-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c1112")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c1112",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1112-fixture.tsx"></script></body></html>`,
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
    const capture = async (name, clip) => {
      await settle();
      await delay(250);
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        ...(clip
          ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true }
          : {}),
      });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const open = async (hash, ready, theme, query = "") => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${server.resolvedUrls.local[0]}__c1112${query}#/p/p-1/${hash}`,
      });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await settle();
    };
    const panel = 'section[aria-label="下一步"]';
    const openCard = (theme, id, query = "") =>
      open(`cards/${id}`, `!!document.querySelector('${panel}')`, theme, query);
    const pick = (selector) =>
      run((selector) => document.querySelector(selector).click(), selector);
    const measure = (scope, question) =>
      run(
        (scope, question) => {
          const rect = (e) => {
            if (!e) return null;
            const r = e.getBoundingClientRect();
            return {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
              right: Math.round(r.right),
              bottom: Math.round(r.bottom),
            };
          };
          const font = (e) => {
            if (!e) return null;
            const s = getComputedStyle(e);
            return `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`;
          };
          const root = scope ? document.querySelector(scope) : null;
          const q = (s) => (root ? root.querySelector(s) : null);
          const part = (s) => {
            const e = q(s);
            return e && { ...rect(e), font: font(e) };
          };
          const radios = root
            ? [...root.querySelectorAll("input[type=radio]")]
            : [];
          // Every option: its row, text, whether anything is cut or hidden.
          const options = radios.map((input) => {
            const row = input.closest("label");
            const texts = row ? [...row.querySelectorAll("span, p")] : [];
            const clipped = texts.some(
              (t) =>
                t.scrollWidth > t.clientWidth + 1 ||
                (getComputedStyle(t).overflow !== "visible" &&
                  t.scrollHeight > t.clientHeight + 1) ||
                getComputedStyle(t).webkitLineClamp !== "none",
            );
            const style = row && getComputedStyle(row);
            return {
              value: input.value,
              text: row?.textContent ?? "",
              length: (row?.textContent ?? "").length,
              ...rect(row),
              visible:
                !!row &&
                row.offsetParent !== null &&
                style.visibility !== "hidden" &&
                !row.closest("[hidden], details:not([open])"),
              clipped,
              selected: input.checked,
              font: font(row?.querySelector("span")),
            };
          });
          const buttons = root
            ? [
                ...root.querySelectorAll(
                  "button[data-ui=button], a[data-ui=button]",
                ),
              ]
                .filter((b) => b.offsetParent)
                .map((b) => ({
                  text: b.textContent.trim(),
                  name: b.getAttribute("aria-label"),
                  variant: [...b.classList].find((c) =>
                    /^ui-button-(?!label)/.test(c),
                  ),
                  ...rect(b),
                  font: font(b),
                  disabled: b.disabled,
                }))
            : [];
          const columns = root
            ? [...root.querySelectorAll("[data-decision-column]")].map((c) => ({
                column: c.dataset.decisionColumn,
                ...rect(c),
                background: getComputedStyle(c).backgroundColor,
              }))
            : [];
          const badges = root
            ? [...root.querySelectorAll("[data-decision-badge]")].map((b) => ({
                text: b.textContent,
                tone: b.dataset.decisionBadge,
                ...rect(b),
                color: getComputedStyle(b).color,
                border: getComputedStyle(b).borderColor,
                background: getComputedStyle(b).backgroundColor,
              }))
            : [];
          const article = document.querySelector("article");
          return {
            viewport: { width: innerWidth, height: innerHeight },
            question,
            scope: root && {
              selector: scope,
              ...rect(root),
              scrollWidth: root.scrollWidth,
              clientWidth: root.clientWidth,
            },
            article: article && {
              ...rect(article),
              content: article.clientWidth,
            },
            parts: root && {
              title: part("h2"),
              question: part("[data-decision-question]"),
              summary: part("[data-decision-summary]"),
              summaryText: part("[data-decision-summary] dd"),
              optionsTitle: part("[data-decision-options-title]"),
              // C-1112: the 改动 row and the recommendation's reason.
              terms: root
                ? [...root.querySelectorAll("[data-decision-summary] dt")].map(
                    (t) => t.textContent,
                  )
                : [],
              changesTerm: (() => {
                const t = root
                  ? [
                      ...root.querySelectorAll("[data-decision-summary] dt"),
                    ].find((t) => t.textContent === "改动")
                  : null;
                return t && { ...rect(t), font: font(t) };
              })(),
              changes: part("[data-decision-changes]"),
              changesText: q("[data-decision-changes]")?.textContent ?? null,
              changesLine: part("[data-decision-changes] > div"),
              files: part("[data-decision-changes] ul"),
              fileItem: part("[data-decision-changes] li"),
              fileItems: root
                ? root.querySelectorAll("[data-decision-changes] li").length
                : 0,
              fileFont: (() => {
                const li = q("[data-decision-changes] li");
                return li && getComputedStyle(li).fontFamily;
              })(),
              toggle: (() => {
                const b = q("[data-decision-changes] button");
                return (
                  b && {
                    ...rect(b),
                    font: font(b),
                    text: b.textContent,
                    expanded: b.getAttribute("aria-expanded"),
                  }
                );
              })(),
              flagNote: part("[data-decision-flag-note]"),
              flagNoteText: q("[data-decision-flag-note]")?.textContent ?? null,
              recommendedBadge: (() => {
                const b = q('[data-decision-badge="recommended"]');
                return b && { ...rect(b), font: font(b), text: b.textContent };
              })(),
              changesOverflow: (() => {
                const c = q("[data-decision-changes]");
                return c ? c.scrollWidth > c.clientWidth : null;
              })(),
              footer: part("[data-decision-footer]"),
              textareas: root.querySelectorAll("textarea").length,
              emphasis: root.querySelectorAll(".ui-button-emphasis").length,
              feedback: [
                ...root.querySelectorAll("[role=alert], [role=status]"),
              ]
                .map((e) => e.textContent.trim())
                .filter(Boolean)
                .join(" | "),
            },
            columns,
            badges,
            options,
            buttons,
            overflow: {
              pageScrollWidth: document.documentElement.scrollWidth,
              page: document.documentElement.scrollWidth > innerWidth,
            },
          };
        },
        scope ?? null,
        question ?? null,
      );
    const record = async (name, scope, question, { keep = false } = {}) => {
      if (!keep)
        await run((scope) => {
          document.activeElement?.blur?.();
          window.scrollTo(0, 0);
          if (scope)
            document.querySelector(scope)?.scrollIntoView({ block: "start" });
        }, scope ?? null);
      await settle();
      const m = await measure(scope, question);
      report.shots.push({ name, stage, ...m });
      // The baseline's sideways overflow is the bug this card fixes: it is
      // reported, not a failure of the capture.
      if (m.overflow.page)
        (stage === "after" ? problems : baselineProblems).push(
          `${name}: page scrolls sideways`,
        );
      if (
        stage === "after" &&
        m.scope &&
        m.scope.scrollWidth > m.scope.clientWidth
      )
        problems.push(`${name}: panel scrolls sideways`);
      if (stage === "after")
        for (const o of m.options)
          if (!o.visible || o.clipped)
            problems.push(`${name}: option ${o.value} not fully shown`);
      await capture(name);
    };
    // The whole panel: the viewport grows to the page for this shot, so the
    // sticky footer sits at the panel's end and nothing is clipped.
    const full = async (name, scope, width) => {
      const height = await run(() => {
        document.activeElement?.blur?.();
        window.scrollTo(0, 0);
        return document.documentElement.scrollHeight;
      });
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await settle();
      const box = await run((scope) => {
        const r = document.querySelector(scope).getBoundingClientRect();
        return {
          x: Math.max(0, Math.floor(r.x) - 8),
          y: Math.max(0, Math.floor(r.y + scrollY) - 8),
          width: Math.min(innerWidth, Math.ceil(r.width) + 16),
          height: Math.ceil(r.height) + 16,
        };
      }, scope);
      await capture(name, box);
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await settle();
    };
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const tag = `${width}-${theme}`;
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
        await open(
          "cards?view=list",
          "!!document.querySelector('.card-table, .card-records')",
          theme,
        );
        await record(`list-${stage}-${tag}.png`);
        for (const [page, id, question] of cases) {
          await run(() => sessionStorage.clear());
          await openCard(theme, id);
          await record(`${page}-${stage}-${tag}.png`, panel, question);
          await full(`full-${page}-${stage}-${tag}.png`, panel, width);
        }
        // Needs You: two rows, Q-60 opened with “处理”.
        await open(
          "needs-you",
          "!!document.querySelector('[data-needs-row]')",
          theme,
        );
        await pick('button[aria-label="处理 Q-60"]');
        await until(
          "!!document.querySelector('article[aria-label=\"拍板 Q-60\"] [data-needs-row-body][data-open]')",
        );
        const row = 'article[aria-label="拍板 Q-60"]';
        await settle();
        await record(`needs-${stage}-${tag}.png`, row, "Q-60");
        await full(`full-needs-${stage}-${tag}.png`, row, width);
        if (stage === "before") continue;
        // 展开全部: every file and asset.
        await run(() => sessionStorage.clear());
        await openCard(theme, "C-60");
        await pick(`${panel} [data-decision-changes] button`);
        await until(
          `document.querySelectorAll('${panel} [data-decision-changes] li').length === 14`,
        );
        await record(`expanded-${tag}.png`, panel, "Q-60");
        await full(`full-expanded-${tag}.png`, panel, width);
      }
  } finally {
    await browser?.close();
    await server.close();
  }
}

if (stages.includes("before") && stages.includes("after")) {
  const browser = await chromium({ args: ["--force-color-profile=srgb"] });
  try {
    await browser.send("Page.navigate", { url: "about:blank" });
    await delay(300);
    const call = (fn, ...a) =>
      browser.evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
    report.diffs = {};
    const pairs = [];
    const pages = ["card60", "card61", "needs"];
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const t = `${width}-${theme}`;
        for (const page of [...pages, "list"])
          pairs.push([
            `${page}-${t}`,
            `${page}-before-${t}.png`,
            `${page}-after-${t}.png`,
          ]);
        for (const page of pages)
          pairs.push([
            `list-${page}-${t}`,
            `list-after-${t}.png`,
            `${page}-after-${t}.png`,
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
          let diff = 0;
          if (pa.width === pb.width && pa.height === pb.height) {
            const x = pixels(pa),
              y = pixels(pb);
            for (let i = 0; i < x.length; i += 4)
              if (
                x[i] !== y[i] ||
                x[i + 1] !== y[i + 1] ||
                x[i + 2] !== y[i + 2] ||
                x[i + 3] !== y[i + 3]
              )
                diff++;
          } else diff = -1;
          const canvas = document.createElement("canvas");
          canvas.width = pa.width + pb.width + 16;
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
      if (/^list-\d/u.test(name)) continue;
      await writeFile(
        resolve(output, `compare-${name}.png`),
        Buffer.from(out.image, "base64"),
      );
      console.log(`Captured compare-${name}.png (diff ${out.diff})`);
    }
  } finally {
    await browser.close();
  }
}
report.problems = problems;
report.baselineProblems = baselineProblems;
await writeFile(
  resolve(output, "c1112-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c1112-measurements.json");
assert.deepEqual(problems, [], "layout problems");
