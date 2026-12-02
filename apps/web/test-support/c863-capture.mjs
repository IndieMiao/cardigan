// C-863: the “标记完成” dialog with its four common results. 1440×1000 and
// 390×844, light and dark, on synthetic data from c863-fixture.tsx (C-48 with
// 3 evidence files), plus the card list (the baseline page) at the same
// viewport and theme for side-by-side comparison. Same browser flags as the
// page-skeleton check. Text fields are blurred before each shot.
//
//   after (default): dialog with nothing chosen, “需求过时，不再做” chosen,
//     a typed result kept while switching to “与其它卡重复”, a refused submit
//     with the choice kept, and the card page after marking it done (the
//     timeline names the end type).
//   --before: the same dialog on the base commit's sources, nothing typed.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c863-capture.mjs <new dir> [--before]
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const outArg = process.argv[2];
const before = process.argv.includes("--before");
assert(outArg, "Pass a new output directory");
const output = resolve(outArg);
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c863-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c863")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c863",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c863-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
const TYPED = "需求过时，不再做：仓库已搬迁，由 C-49 覆盖。";
let browser;
const report = { mode: before ? "before" : "after", shots: [] };
try {
  await mkdir(output);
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
  const blur = () => run(() => document.activeElement?.blur?.());
  const shot = async (name) => {
    await blur();
    await settle();
    await delay(250);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(resolve(output, name), Buffer.from(data, "base64"));
    console.log(`Captured ${name}`);
  };
  const open = async (hash, ready, theme, query = "") => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c863${query}#/p/p-1/${hash}`,
    });
    await until(ready);
    await evaluate("document.fonts.ready.then(() => true)");
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await settle();
  };
  const click = (selector, text) =>
    run(
      (selector, text) => {
        const el = [...document.querySelectorAll(selector)].find(
          (e) => e.textContent.trim() === text,
        );
        if (!el) throw new Error(`No ${selector} “${text}”`);
        el.click();
      },
      selector,
      text,
    );
  // React tracks the value setter; type through the native one.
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
  const measure = () =>
    run(() => {
      const rect = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          bottom: Math.round(r.bottom),
          right: Math.round(r.right),
        };
      };
      const font = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e);
        return `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`;
      };
      const button = (e) => ({
        text: e.textContent.trim(),
        variant: [...e.classList].find((c) => /^ui-button-(?!label)/.test(c)),
        pressed: e.getAttribute("aria-pressed"),
        ...rect(e),
        font: font(e),
        paddingInline: getComputedStyle(e).paddingInlineStart,
        borderRadius: getComputedStyle(e).borderRadius,
        background: getComputedStyle(e).backgroundColor,
        color: getComputedStyle(e).color,
        disabled: e.disabled,
        ariaDisabled: e.getAttribute("aria-disabled"),
      });
      const dialog = document.querySelector(
        "[role=dialog]:has(form[aria-label='标记完成'])",
      );
      const form = dialog?.querySelector("form");
      const group = form?.querySelector("fieldset[aria-label='常用结果']");
      const presets = group ? [...group.querySelectorAll("button")] : [];
      const legend = form?.querySelector(
        ".ui-dialog-fields > fieldset > legend",
      );
      const textarea = form?.querySelector("textarea");
      const body = dialog?.querySelector(".ui-dialog-body");
      const toolbar = document.querySelector(".cards-page-actions button");
      const timeline = [...document.querySelectorAll(".system-line span")]
        .map((e) => e.textContent.trim())
        .filter((t) => t.startsWith("标记了卡片完成"));
      const rows = presets.map((p) => Math.round(p.getBoundingClientRect().y));
      return {
        viewport: { width: innerWidth, height: innerHeight },
        dialog: dialog && {
          ...rect(dialog),
          header: rect(dialog.querySelector(".ui-dialog-header")),
          body: body && {
            ...rect(body),
            scrollHeight: body.scrollHeight,
            clientHeight: body.clientHeight,
          },
          footer: rect(dialog.querySelector(".ui-dialog-footer")),
          scrollWidth: dialog.scrollWidth,
          clientWidth: dialog.clientWidth,
        },
        legend: legend && {
          ...rect(legend),
          text: legend.textContent,
          font: font(legend),
        },
        presetGroup: group && {
          ...rect(group),
          scrollWidth: group.scrollWidth,
          clientWidth: group.clientWidth,
          rows: new Set(rows).size,
          gaps: presets
            .slice(1)
            .map((p, i) =>
              Math.round(p.getBoundingClientRect().y) === rows[i]
                ? Math.round(
                    p.getBoundingClientRect().x -
                      presets[i].getBoundingClientRect().right,
                  )
                : `row ${Math.round(p.getBoundingClientRect().y - presets[i].getBoundingClientRect().bottom)}`,
            ),
        },
        presets: presets.map(button),
        legendToPresets:
          legend && group
            ? Math.round(
                group.getBoundingClientRect().y -
                  legend.getBoundingClientRect().bottom,
              )
            : null,
        presetsToTextarea:
          group && textarea
            ? Math.round(
                textarea.getBoundingClientRect().y -
                  group.getBoundingClientRect().bottom,
              )
            : null,
        textarea: textarea && {
          ...rect(textarea),
          font: font(textarea),
          readOnly: textarea.readOnly,
          value: textarea.value,
          label: textarea.getAttribute("aria-label"),
        },
        footerButtons: dialog
          ? [...dialog.querySelectorAll(".ui-dialog-footer button")].map(button)
          : [],
        evidenceButtons: form
          ? [
              ...form.querySelectorAll(
                "fieldset:not([aria-label]) [data-ui=button], fieldset > div button",
              ),
            ]
              .filter((e) => !e.closest("fieldset[aria-label='常用结果']"))
              .map((e) => ({ text: e.textContent.trim(), ...rect(e) }))
          : [],
        alert: dialog?.querySelector("[role=alert]")?.textContent ?? null,
        toolbarControl: toolbar && { ...rect(toolbar), font: font(toolbar) },
        timeline,
        cardResolution:
          document.querySelector("section[aria-label='下一步'] h2")
            ?.textContent ?? null,
        overflow: {
          page: document.documentElement.scrollWidth > innerWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
        },
      };
    });
  const record = async (name) => {
    report.shots.push({ name, ...(await measure()) });
    await shot(name);
  };
  const openDialog = async (id, theme, query = "") => {
    await open(
      `cards/${id}`,
      "!!document.querySelector('article.card-page .card-main')",
      theme,
      query,
    );
    await click("section[aria-label='下一步'] button", "标记完成");
    await until("!!document.querySelector('[role=dialog] form textarea')");
    await settle();
  };
  const preset = (text) =>
    click("[role=dialog] fieldset[aria-label='常用结果'] button", text);
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const height = width === 390 ? 844 : 1000;
      const tag = `${width}-${theme}`;
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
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
      await record(`list-${tag}.png`);
      await openDialog("C-48", theme);
      if (before) {
        await record(`before-dialog-${tag}.png`);
        continue;
      }
      await record(`dialog-default-${tag}.png`);
      await preset("需求过时，不再做");
      await settle();
      await record(`dialog-wontdo-${tag}.png`);
      // A typed result stays when another preset is chosen.
      await type("[role=dialog] textarea", TYPED);
      await preset("与其它卡重复");
      await settle();
      await record(`dialog-typed-duplicate-${tag}.png`);
      // Refused: the choice and the text stay, the reason shows in the dialog.
      await openDialog("C-48", theme, "?done=fail");
      await preset("与其它卡重复");
      await click("[role=dialog] .ui-dialog-footer button", "确认完成");
      await until("!!document.querySelector('[role=dialog] [role=alert]')");
      await settle();
      await record(`dialog-failed-${tag}.png`);
      // Done with “需求过时，不再做”: the timeline names the end type.
      await openDialog("C-48", theme, "?done=ok");
      await preset("需求过时，不再做");
      await click("[role=dialog] .ui-dialog-footer button", "确认完成");
      await until(
        "!document.querySelector('[role=dialog]') && [...document.querySelectorAll('.system-line span')].some((e) => e.textContent.startsWith('标记了卡片完成'))",
      );
      await run(() => {
        const tab = [...document.querySelectorAll("[role=tab]")].find((e) =>
          e.textContent.trim().startsWith("时间线"),
        );
        tab.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0 }),
        );
        tab.click();
      });
      await until(
        "[...document.querySelectorAll('.system-line span')].some((e) => e.textContent.startsWith('标记了卡片完成') && e.getClientRects().length)",
      );
      await run(() =>
        [...document.querySelectorAll(".system-line span")]
          .find((e) => e.textContent.startsWith("标记了卡片完成"))
          .scrollIntoView({ block: "center" }),
      );
      await settle();
      await record(`timeline-wontdo-${tag}.png`);
    }
} finally {
  await writeFile(
    resolve(output, "measurements.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  ).catch(() => {});
  await browser?.close();
  await server.close();
}
