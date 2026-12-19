import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

// C-1035 evidence: the authorization panel (before: ten-odd switch rows; after:
// one checklist with one “保存”), the cards page at the same width and theme
// for side-by-side comparison, and after the change the changed, leave-asks,
// saved and failed states. Synthetic fixture only (c1035-fixture.tsx).
// Usage: node c1035-capture.mjs <output-dir>
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c1035");
await mkdir(output, { recursive: true });
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1035-fixture",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (!request.url?.startsWith("/__c1035")) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(
              "/__c1035",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1035-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
const report = { scenes: {} };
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
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression) => {
    const deadline = Date.now() + 15000;
    while (!(await evaluate(expression))) {
      if (Date.now() >= deadline)
        assert.fail(
          `Timed out: ${expression}\n${await evaluate("location.href + ' ' + document.body.innerText.slice(0, 400)")}`,
        );
      await delay(40);
    }
  };
  const settle = () =>
    run(async () => {
      await document.fonts.ready;
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
    });
  const measure = () =>
    run(() => {
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e);
        return {
          text: e.textContent.trim().slice(0, 24),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
        };
      };
      const seen = (e) =>
        !e.closest("[hidden]") && e.getBoundingClientRect().width > 0;
      const content = document.querySelector(
        "[data-settings-content]:not([hidden])",
      );
      const limit = content
        ? content.getBoundingClientRect().right + 0.5
        : innerWidth;
      const start = content ? content.getBoundingClientRect().left - 0.5 : 0;
      const overflowing = [...(content?.querySelectorAll("*") ?? [])]
        .filter((e) => {
          if (e.closest("[hidden]")) return false;
          const r = e.getBoundingClientRect();
          return r.width > 0 && (r.right > limit || r.left < start);
        })
        .slice(0, 8)
        .map(box);
      const all = (selector) =>
        [...(content?.querySelectorAll(selector) ?? [])].filter(seen);
      const rows = all("[data-settings-row]");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        pageTitle: box(document.querySelector(".ui-page-header h1")),
        nav: box(document.querySelector("nav[aria-label='设置分栏']")),
        content: box(content),
        panelTitle: box(content?.querySelector("h2")),
        groups: all("h3").map(box),
        groupFrames: all("[data-settings-group] > div[id]").map(box),
        rows: rows.map((row) => ({
          ...box(row),
          label: box(row.querySelector("label, span[id]")),
          control: box(row.querySelector("[role=checkbox], [role=switch]")),
          status: box(row.querySelector(".status")),
        })),
        controls: {
          buttons: all("button:not([role=switch]):not([role=checkbox])").map(
            (b) => b.getAttribute("aria-label") ?? b.textContent.trim(),
          ),
          switches: all("[role=switch]").length,
          checkboxes: all("[role=checkbox]").length,
          descriptions: all("p").map((p) => p.textContent.trim()),
        },
        save: box(
          all("button").find((b) => b.textContent.trim() === "保存") ?? null,
        ),
        feedback: [...document.querySelectorAll(".request-feedback")]
          .map((e) => e.textContent.trim())
          .filter(Boolean),
        dialog: box(document.querySelector("[role=dialog], [role=dialog]")),
        overflowing,
      };
    });
  const cardsMeasure = () =>
    run(() => {
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e);
        return {
          text: e.textContent.trim().slice(0, 24),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
        };
      };
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        pageTitle: box(document.querySelector(".ui-page-header h1")),
        toolbarControl: box(
          document.querySelector(
            "[data-ui=select-trigger], .ui-select-trigger",
          ),
        ),
      };
    });
  const shoot = async (name, full = false) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
    if (!full) return;
    const { cssContentSize } = await send("Page.getLayoutMetrics");
    const width = await evaluate("innerWidth");
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width,
        height: Math.ceil(cssContentSize.height),
        scale: 1,
      },
    });
    await writeFile(
      resolve(output, `${name}-full.png`),
      Buffer.from(shot.data, "base64"),
    );
  };
  const scene = async (name, full = false) => {
    await settle();
    const metrics = await measure();
    report.scenes[name] = metrics;
    assert.equal(
      metrics.scrollWidth,
      metrics.innerWidth,
      `${name}: horizontal overflow`,
    );
    assert.equal(metrics.overflowing.length, 0, `${name}: outside the column`);
    await shoot(name, full);
  };
  let theme;
  const open = async (path, ready) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}${path}`,
    });
    await until(ready);
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await settle();
  };
  const clickText = (selector, text) =>
    run(
      (selector, text) => {
        const target = [...document.querySelectorAll(selector)].find(
          (e) =>
            !e.closest("[hidden]") &&
            e.getBoundingClientRect().width > 0 &&
            e.textContent.trim() === text,
        );
        if (!target) throw new Error(`Missing ${selector} ${text}`);
        target.click();
      },
      selector,
      text,
    );
  const ready =
    "!!document.querySelector('[data-settings-content]:not([hidden]) [data-settings-row]')";
  const checklist = () =>
    evaluate(
      "!!document.querySelector('[data-settings-content]:not([hidden]) [role=checkbox]')",
    );
  for (const width of [1440, 390])
    for (theme of ["light", "dark"]) {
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
      const tag = `${width}-${theme}`;
      await open(
        "__c1035#/p/p-1/cards?view=list",
        "!!document.querySelector('.card-table, .card-records')",
      );
      await delay(200);
      await settle();
      report.scenes[`cards-${tag}`] = await cardsMeasure();
      await shoot(`cards-${tag}`);
      await open("__c1035#/p/p-1/settings", ready);
      await scene(`authorization-${tag}`, true);
      if (!(await checklist())) continue;
      // Tick 花钱 (by its name) and untick 对外发布 (the checkbox itself).
      await clickText("[data-settings-content]:not([hidden]) label", "花钱");
      await run(() => {
        const label = [...document.querySelectorAll("label")].find(
          (l) => l.textContent.trim() === "对外发布",
        );
        document.getElementById(label.htmlFor).click();
      });
      await scene(`changed-${tag}`, true);
      // Leaving for another panel asks first; “继续编辑” keeps the ticks.
      await clickText("nav[aria-label='设置分栏'] button", "机器");
      await until("!!document.querySelector('[role=dialog]')");
      await delay(200);
      await scene(`leave-${tag}`);
      await clickText("[role=dialog] button", "继续编辑");
      await until("!document.querySelector('[role=dialog]')");
      assert.equal(
        await evaluate(
          "document.querySelectorAll('[data-settings-content]:not([hidden]) [role=checkbox][data-state=checked]').length",
        ),
        report.scenes[`changed-${tag}`].controls.checkboxes -
          report.scenes[`changed-${tag}`].rows.filter(
            (r) =>
              r.status?.text.endsWith("由人拍板") ||
              r.status?.text.endsWith("由人确认"),
          ).length,
      );
      await clickText("[data-settings-content]:not([hidden]) button", "保存");
      await until(
        "[...document.querySelectorAll('.request-feedback')].some((e) => e.textContent.includes('授权已保存'))",
      );
      await scene(`saved-${tag}`, true);
      // A refused save keeps the tick and names what failed and why.
      await open("__c1035?fail#/p/p-1/settings", ready);
      await clickText("[data-settings-content]:not([hidden]) label", "花钱");
      await clickText("[data-settings-content]:not([hidden]) button", "保存");
      await until("!!document.querySelector('.request-feedback-error')");
      await delay(200);
      await scene(`failed-${tag}`, true);
    }
} finally {
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser?.close();
  await server.close();
}
