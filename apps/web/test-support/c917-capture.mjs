// C-917: several questions of one card for the owner, on synthetic data from
// c917-fixture.tsx (C-515 with Q-834 by 王熙凤 and Q-835 by 林黛玉, as on
// SEN-C-515). No server or database.
// Page-skeleton browser flags, 1440×1000 and 390×1000 × light/dark, DPR 1.
//
// Both stages (before: the baseline commit's src/, C917_BASELINE_REF):
//   list-*            the card list (the baseline page);
//   needs-*           Needs You “待拍板”, both rows folded;
//   needs-open-*      the same, Q-834 unfolded;
//   card-*            C-515's “下一步” (Q-834).
// After only: card-answered-* (Q-834 answered with “其他” in the panel: Q-835
//   takes it, marked), needs-stale-* (Needs You after that, Q-835 unfolded),
//   card-refused-* (the answer is refused as already answered),
//   card-current-first-* (C-920: Q-836 raised after the answer leads, the
//   outdated Q-835 is listed below it, marked).
// compare-*: before | after of every page, and the card list | the changed
//   page at the same width and theme, with the differing pixels.
// c917-measurements.json: boxes, type, tags, list rows and scroll widths.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c917-capture.mjs <new dir>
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
  process.env.C917_BASELINE_REF ?? "0fe531b7ce13de59b1fe3f9519456da98778cebe";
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
  data: "synthetic: card C-515 with 2 open owner decisions (Q-834 by 王熙凤, Q-835 by 林黛玉), no other items; card list of that 1 card",
  viewport: "1440×1000 / 390×1000, DPR 1",
  shots: [],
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
        name: "c917-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c917")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c917",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c917-fixture.tsx"></script></body></html>`,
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
    const shot = async (name, scroll) => {
      await run((scroll) => {
        document.activeElement?.blur?.();
        window.scrollTo(0, 0);
        if (scroll)
          document.querySelector(scroll)?.scrollIntoView({ block: "start" });
      }, scroll ?? null);
      await settle();
      await delay(250);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const open = async (hash, ready, theme, query = "") => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${server.resolvedUrls.local[0]}__c917${query}#/p/p-1/${hash}`,
      });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await settle();
    };
    const tabs = { decision: "待拍板", action: "待你执行" };
    const openNeeds = async (theme, tab, row, query = "") => {
      await open(
        "needs-you",
        "!!document.querySelector('[role=tab]:not([disabled])')",
        theme,
        query,
      );
      await run((label) => {
        const tab = [...document.querySelectorAll("[role=tab]")].find((t) =>
          t.textContent.startsWith(label),
        );
        tab.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0 }),
        );
        tab.click();
      }, tabs[tab]);
      await until(
        `!!document.querySelector('[role=tabpanel]:not([hidden]) article[aria-label="${row}"]')`,
      );
      await run((row) => {
        document
          .querySelector(
            `[role=tabpanel]:not([hidden]) article[aria-label="${row}"] [data-needs-row-toggle]`,
          )
          .click();
      }, row);
      await until(
        `document.querySelector('article[aria-label="${row}"] [data-needs-row-toggle]')?.getAttribute('aria-expanded') === 'true'`,
      );
      await settle();
    };
    const openCard = (theme, id, query = "") =>
      open(
        `cards/${id}`,
        "!!document.querySelector('section[aria-label=\"下一步\"]')",
        theme,
        query,
      );
    // Types into a field the way React sees it.
    const type = (selector, value) =>
      run(
        (selector, value) => {
          const field = document.querySelector(selector);
          const set = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value",
          ).set;
          set.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        },
        selector,
        value,
      );
    const pick = (selector) =>
      run((selector) => document.querySelector(selector).click(), selector);
    const measure = (scope) =>
      run((scope) => {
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
        const tags = root
          ? [...root.querySelectorAll(".status")]
              .filter((t) => t.offsetParent)
              .map((t) => ({
                text: t.textContent.trim(),
                ...rect(t),
                font: font(t),
              }))
          : [];
        const list = root?.querySelector('ul[aria-label="本卡其它待拍板"]');
        const part = list?.closest("section");
        const rows = list
          ? [...list.children].map((li) => {
              const [name, detail] = li.children;
              return {
                ...rect(li),
                name: name && {
                  text: name.textContent,
                  ...rect(name),
                  font: font(name),
                },
                detail: detail && {
                  text: detail.textContent,
                  ...rect(detail),
                  font: font(detail),
                },
              };
            })
          : [];
        const choice = root?.querySelector("label:has(input[type=radio])");
        const heading = part?.querySelector("h3");
        const flags = root
          ? [...root.querySelectorAll("p")].find((p) =>
              p.textContent.includes("同卡有新答复"),
            )
          : null;
        const alertIn = (el) =>
          el
            ? [...el.querySelectorAll("[role=alert], [role=status]")]
                .map((e) => e.textContent.trim())
                .filter(Boolean)
                .join(" | ")
            : null;
        const toolbar = document.querySelector(".cards-page-actions button");
        return {
          viewport: { width: innerWidth, height: innerHeight },
          scope: root && {
            selector: scope,
            ...rect(root),
            title: root.querySelector("h2, h3")?.textContent ?? null,
            tags,
            siblings: list && {
              heading: heading && {
                text: heading.textContent,
                ...rect(heading),
                font: font(heading),
              },
              ...rect(list),
              rows,
              gapBelowHeading: heading
                ? Math.round(
                    list.getBoundingClientRect().y -
                      heading.getBoundingClientRect().bottom,
                  )
                : null,
              leftVsChoice: choice
                ? Math.round(
                    list.getBoundingClientRect().x -
                      choice.getBoundingClientRect().x,
                  )
                : null,
              widthVsChoice: choice
                ? Math.round(
                    list.getBoundingClientRect().width -
                      choice.getBoundingClientRect().width,
                  )
                : null,
            },
            choice: choice && { ...rect(choice), font: font(choice) },
            flags: flags && {
              text: flags.textContent,
              ...rect(flags),
              font: font(flags),
            },
            feedback: alertIn(root),
          },
          toolbarControl: toolbar && { ...rect(toolbar), font: font(toolbar) },
          overflow: {
            pageScrollWidth: document.documentElement.scrollWidth,
            page: document.documentElement.scrollWidth > innerWidth,
          },
        };
      }, scope ?? null);
    const record = async (name, scope) => {
      await run((scope) => {
        window.scrollTo(0, 0);
        if (scope)
          document.querySelector(scope)?.scrollIntoView({ block: "start" });
      }, scope ?? null);
      const m = await measure(scope);
      report.shots.push({ name, stage, ...m });
      if (m.overflow.page) problems.push(`${name}: page scrolls sideways`);
      await shot(name, scope);
    };
    const panel = 'section[aria-label="下一步"]';
    const row = (label) => `article[aria-label="${label}"]`;
    const list = "[role=tabpanel]:not([hidden])";
    const needsTab = async (theme, query = "") => {
      await open(
        "needs-you",
        "!!document.querySelector('[role=tab]:not([disabled])')",
        theme,
        query,
      );
      await until(`!!document.querySelector('${list} article')`);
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
        await needsTab(theme);
        await record(`needs-${stage}-${tag}.png`, list);
        await openNeeds(theme, "decision", "拍板 Q-834");
        await record(`needs-open-${stage}-${tag}.png`, row("拍板 Q-834"));
        await openCard(theme, "C-515");
        await record(`card-${stage}-${tag}.png`, panel);
        if (stage === "before") continue;
        // Refused: answered meanwhile elsewhere.
        await openCard(theme, "C-515", "?answer=fail");
        await pick(`${panel} input[type=radio][value=pass]`);
        await pick(`${panel} [data-next-actions] button`);
        await until(`!!document.querySelector('${panel} [role=alert]')`);
        await record(`card-refused-${tag}.png`, panel);
        // Answer Q-834 with “其他” in the panel: Q-835 takes it, marked.
        await openCard(theme, "C-515");
        await pick(`${panel} input[type=radio][value=_other]`);
        await type(`${panel} textarea`, "按第 3 版改两处再定");
        await pick(`${panel} [data-next-actions] button`);
        await until(
          `document.querySelector('${panel} h2')?.textContent.includes('Q-835')`,
        );
        await settle();
        await record(`card-answered-${tag}.png`, panel);
        // C-920: a current Q-836 leads; the outdated Q-835 is listed, marked.
        await openCard(theme, "C-515", "?done=Q-834&extra=1");
        await record(`card-current-first-${tag}.png`, panel);
        // Needs You then: only Q-835, marked; unfolded.
        await openNeeds(theme, "decision", "拍板 Q-835", "?done=Q-834");
        await record(`needs-stale-${tag}.png`, row("拍板 Q-835"));
      }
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
      for (const page of ["needs", "needs-open", "card", "list"])
        pairs.push([
          `${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of [
        "needs-after",
        "needs-open-after",
        "card-after",
        "card-answered",
        "card-current-first",
        "needs-stale",
      ])
        pairs.push([
          `list-${page.replace(/-after$/u, "")}-${t}`,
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
    // The unchanged card list only reports its difference.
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
report.problems = problems;
await writeFile(
  resolve(output, "c917-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c917-measurements.json");
assert.deepEqual(problems, [], "layout problems");
