// C-995 evidence: the “编辑” entry of the signed-in member's own comments,
// the edit box (mentions list open), a failed save with its reason under the
// box, and the “已编辑” versions dialog. Synthetic fixture only
// (c995-fixture.tsx); no backend, database or production records.
// Usage: CHROMIUM_PATH=... node test-support/c995-capture.mjs <output-dir> [before|after] [before-dir]
// For `before`, first check out the baseline's apps/web/src
// (`git checkout <base> -- apps/web/src`; CSS imports are read from disk),
// then restore it with `git checkout HEAD -- apps/web/src`. The before run
// shows the timeline only (the baseline has no edit states).
// With a before-dir it also writes before|after side-by-side images and
// per-image pixel differences. Every run writes each state beside the card
// list (the reference page) at the same width and theme.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c995-evidence");
const phase = process.argv[3] === "before" ? "before" : "after";
const before = process.argv[4] ? resolve(process.argv[4]) : undefined;
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c995-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c995")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c995",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c995-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
const WIDTHS = [1440, 390];
const results = [];
const shots = {};
let browser;
try {
  await mkdir(output, { recursive: true });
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
  const version = await send("Browser.getVersion");
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression, ms = 20000) => {
    const end = Date.now() + ms;
    while (!(await evaluate(expression))) {
      assert(Date.now() < end, expression);
      await delay(50);
    }
  };
  const settle = () =>
    run(async () => {
      await document.fonts.ready;
      document.activeElement?.blur();
      window.scrollTo(0, 0);
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
    });
  const open = async (width, theme, hash) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    });
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c995${hash}`,
    });
    await until(
      "document.readyState === 'complete' && !!document.querySelector('#root > *')",
    );
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
  };
  const measure = () =>
    run(() => {
      const px = (v) => Math.round(Number.parseFloat(v) * 100) / 100;
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) };
      };
      const font = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e);
        return {
          size: s.fontSize,
          line: s.lineHeight,
          weight: s.fontWeight,
          color: s.color,
        };
      };
      const edit = document.querySelector("[aria-label='修改评论']");
      const dialog = document.querySelector("[role=dialog]");
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        entries: [...document.querySelectorAll(".timeline-entry")]
          .filter((li) => li.querySelector(".timeline-head"))
          .map((li) => {
            const head = li.querySelector(".timeline-head");
            const when = head.querySelector(".timeline-when");
            const time = when?.querySelector("time");
            const editButton = head.querySelector("[data-comment-edit]");
            const edited = [...head.querySelectorAll("button")].find(
              (b) => b.textContent === "已编辑",
            );
            const r = (e) => e?.getBoundingClientRect();
            return {
              id: li.id,
              head: box(head),
              headScrollWidth: head.scrollWidth,
              headClientWidth: head.clientWidth,
              when: box(when),
              timeFont: font(time),
              edit: editButton
                ? {
                    box: box(editButton),
                    font: font(editButton),
                    label: editButton.getAttribute("aria-label"),
                    rightGap: px(r(head).right - r(editButton).right),
                    centreOffsetFromTime: px(
                      r(editButton).top +
                        r(editButton).height / 2 -
                        (r(time).top + r(time).height / 2),
                    ),
                  }
                : null,
              edited: edited
                ? {
                    box: box(edited),
                    font: font(edited),
                    gapToTime: px(r(time).left - r(edited).right),
                  }
                : null,
            };
          }),
        editBox: edit
          ? {
              box: box(edit),
              textarea: box(edit.querySelector("textarea")),
              textareaFont: font(edit.querySelector("textarea")),
              buttons: [
                ...edit.querySelectorAll(".comment-actions button"),
              ].map((b) => ({
                text: b.textContent,
                box: box(b),
                font: font(b),
              })),
              alert: edit.querySelector("[role=alert]")
                ? {
                    text: edit.querySelector("[role=alert]").textContent,
                    box: box(edit.querySelector("[role=alert]")),
                    font: font(edit.querySelector("[role=alert]")),
                  }
                : null,
              options: [...document.querySelectorAll("[role=option]")].map(
                (o) => o.textContent,
              ),
            }
          : null,
        dialog: dialog
          ? {
              box: box(dialog),
              title: font(dialog.querySelector("h2")),
              items: [...dialog.querySelectorAll("li")].map((li) => ({
                head: li.querySelector("p")?.textContent,
                headFont: font(li.querySelector("p")),
                titleFont: font(li.querySelector("p > span")),
                bodyFont: font(li.querySelector(".markdown")),
                box: box(li),
              })),
              scrollWidth: dialog.scrollWidth,
              clientWidth: dialog.clientWidth,
            }
          : null,
      };
    });
  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    shots[name] = data;
    await writeFile(resolve(output, name), Buffer.from(data, "base64"));
  };
  const record = async (name) => {
    await settle();
    await delay(200);
    const metrics = await measure();
    assert(!metrics.overflow, `${name}: page overflows`);
    await shot(name);
    results.push({ name, ...metrics });
    console.log(`Captured ${name}`);
    return metrics;
  };

  const click = (selector, text) =>
    run(
      (selector, text) => {
        const node = [...document.querySelectorAll(selector)].find(
          (n) => !text || n.textContent === text,
        );
        if (!node) throw new Error(`missing ${selector} ${text}`);
        node.click();
      },
      selector,
      text,
    );
  const scrollTo = async (id) => {
    const go = () =>
      run(
        (id) => document.getElementById(id)?.scrollIntoView({ block: "start" }),
        id,
      );
    await go();
    await settle();
    await go();
    await delay(200);
  };
  const capture = async (name, { keepFocus = false } = {}) => {
    if (!keepFocus) await settle();
    await delay(200);
    const metrics = await measure();
    assert(!metrics.overflow, `${name}: page overflows`);
    await shot(name);
    results.push({ name, ...metrics });
    console.log(`Captured ${name}`);
  };
  const states =
    phase === "before"
      ? ["timeline"]
      : ["timeline", "editing", "failed", "history"];
  for (const width of WIDTHS)
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      // The reference page at the same width and theme.
      await open(width, theme, "#/p/p-1/cards?view=list");
      await until("!!document.querySelector('.card-table')");
      await record(`list-${suffix}`);
      for (const state of states) {
        await open(width, theme, "#/p/p-1/cards/C-1");
        await until("!!document.querySelector('[role=tab]')");
        await run(() =>
          [...document.querySelectorAll("[role=tab]")]
            .find((t) => t.textContent?.startsWith("时间线"))
            ?.click(),
        );
        await until("document.querySelectorAll('.timeline-entry').length >= 4");
        await settle();
        if (state === "timeline") {
          await scrollTo("entry-C-1#8");
          await capture(`timeline-${suffix}`, { keepFocus: true });
        } else if (state === "editing") {
          await click("[data-comment-edit]");
          await until(
            "!!document.querySelector(\"[aria-label='修改评论'] textarea\")",
          );
          // Type “ @顾” at the end: the mention list opens.
          await run(() => {
            const field = document.querySelector(
              "[aria-label='修改评论'] textarea",
            );
            field.focus();
            const value = `${field.value} @顾`;
            Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              "value",
            ).set.call(field, value);
            field.setSelectionRange(value.length, value.length);
            field.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await until("document.querySelectorAll('[role=option]').length > 0");
          await scrollTo("entry-C-1#8");
          await run(() =>
            document.querySelector("[aria-label='修改评论'] textarea").focus(),
          );
          await capture(`editing-${suffix}`, { keepFocus: true });
        } else if (state === "failed") {
          await run(() => {
            window.__c995Fail = true;
          });
          await click("[data-comment-edit]");
          await until(
            "!!document.querySelector(\"[aria-label='修改评论'] textarea\")",
          );
          await run(() => {
            const field = document.querySelector(
              "[aria-label='修改评论'] textarea",
            );
            const value = `${field.value}改过一处。`;
            Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              "value",
            ).set.call(field, value);
            field.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await click(
            "[aria-label='修改评论'] .comment-actions button",
            "保存",
          );
          await until(
            "!!document.querySelector(\"[aria-label='修改评论'] [role=alert] span\")",
          );
          await scrollTo("entry-C-1#8");
          await capture(`failed-${suffix}`, { keepFocus: true });
        } else {
          await scrollTo("entry-C-1#5");
          await click("#entry-C-1\\#5 .timeline-head button", "已编辑");
          await until("!!document.querySelector('[role=dialog] li')");
          await capture(`history-${suffix}`, { keepFocus: true });
        }
      }
    }
  assert.deepEqual(browser.errors, []);

  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.navigate", { url: "about:blank" });
  await until("location.href === 'about:blank'");
  const images = (fn, ...args) =>
    run(
      async (fn, ...args) => {
        const load = (src) =>
          new Promise((r) => {
            const img = new Image();
            img.onload = () => r(img);
            img.src = `data:image/png;base64,${src}`;
          });
        const imgs = await Promise.all(args.map(load));
        return new Function("imgs", fn)(imgs);
      },
      fn,
      ...args,
    );
  const pair = (left, right) =>
    images(
      `const [l, r] = imgs; const c = document.createElement("canvas");
       c.width = l.width + r.width + 16; c.height = Math.max(l.height, r.height);
       const x = c.getContext("2d"); x.fillStyle = "#888"; x.fillRect(0, 0, c.width, c.height);
       x.drawImage(l, 0, 0); x.drawImage(r, l.width + 16, 0);
       return c.toDataURL("image/png").split(",")[1];`,
      left,
      right,
    );
  for (const width of WIDTHS)
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      for (const page of states)
        await writeFile(
          resolve(output, `reference-${page}-${suffix}`),
          Buffer.from(
            await pair(shots[`list-${suffix}`], shots[`${page}-${suffix}`]),
            "base64",
          ),
        );
    }
  const diffs = {};
  if (before) {
    for (const name of Object.keys(shots)) {
      if (!existsSync(resolve(before, name))) continue;
      const old = (await readFile(resolve(before, name))).toString("base64");
      diffs[name] = await images(
        `const [a, b] = imgs; if (a.width !== b.width || a.height !== b.height) return "size";
         const px = (img) => { const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
           const x = c.getContext("2d"); x.drawImage(img, 0, 0); return x.getImageData(0, 0, img.width, img.height).data; };
         const [p, q] = [px(a), px(b)]; let n = 0;
         for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i+1] !== q[i+1] || p[i+2] !== q[i+2] || p[i+3] !== q[i+3]) n++;
         return n;`,
        old,
        shots[name],
      );
      if (!name.startsWith("list-"))
        await writeFile(
          resolve(output, `side-by-side-${name}`),
          Buffer.from(await pair(old, shots[name]), "base64"),
        );
    }
  }
  await writeFile(
    resolve(output, "measurements.json"),
    `${JSON.stringify(
      {
        phase,
        sha: git("rev-parse", "HEAD"),
        tree: git("rev-parse", "HEAD^{tree}"),
        dirty: git("status", "--porcelain") !== "",
        source: git("rev-parse", "HEAD:apps/web/src"),
        changedSource: git("status", "--porcelain", "--", "src"),
        browser: version,
        viewport: "1440x1000 / 390x1000, DPR 1",
        fonts:
          "Inter Variable, Noto Sans SC Variable, JetBrains Mono Variable (lockfile)",
        data: "c995-fixture.tsx: 1 card, 4 timeline comments (2 by the signed-in member M-1, one edited twice with 3 versions; 1 by member M-2; 1 Agent comment); 2 mention candidates; fixed clock 2026-01-01 00:00 UTC",
        cases: results,
        diffs,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Wrote ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
