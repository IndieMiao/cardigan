import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

// C-1110 evidence (C-1109 方案 B): the cards list (跨项目 column, 关联
// filter, hover list), the board (markers), the card detail (关联项目 /
// 被关联, also as a member without a grant for FNKD), the project switcher
// (FNK group first) and 设置 → 高级 → 项目组 (table, drawer, failed save),
// at 1440/390 in light and dark. Synthetic fixture only (c1110-fixture.tsx):
// no backend, live data or real account. `--before` captures the scenes
// that exist before this card from the same fixture (run it in a checkout
// of the baseline); `--pair <before-dir>` adds before|after images of the
// same width and theme. report.json holds the measurements.
// Usage: node c1110-capture.mjs <output-dir> [--before] [--pair <dir>]
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c1110");
const before = process.argv.includes("--before");
const pairIndex = process.argv.indexOf("--pair");
const pairDir =
  pairIndex > 0 ? resolve(process.argv[pairIndex + 1] ?? "") : undefined;
await mkdir(output, { recursive: true });
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1110-fixture",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (!request.url?.startsWith("/__c1110")) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(
              "/__c1110",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cardigan</title></head><body><div id="root"></div><script type="module" src="/test-support/c1110-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
const report = { mode: before ? "before" : "after", scenes: {} };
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
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression) => {
    const deadline = Date.now() + 15000;
    while (!(await evaluate(expression))) {
      assert(Date.now() < deadline, `Timed out: ${expression}`);
      await delay(40);
    }
  };
  const settle = async () => {
    await delay(150);
    await run(async () => {
      await document.fonts.ready;
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
    });
  };
  const press = async (key, code, windowsVirtualKeyCode) => {
    for (const type of ["keyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode,
      });
  };
  const measure = () =>
    run(() => {
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e);
        return {
          text: (e.getAttribute("aria-label") ?? e.textContent.trim()).slice(
            0,
            40,
          ),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
          color: s.color,
        };
      };
      const find = (selector, text) =>
        [...document.querySelectorAll(selector)].find((e) =>
          e.textContent.trim().startsWith(text),
        );
      const main = document.querySelector("main") ?? document.body;
      const marker = main.querySelector("[aria-label^='跨项目关联：']");
      const dialog = document.querySelector("[role=dialog]");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        filter: box(find("main [role=combobox]", "关联")),
        status: box(find("main [role=combobox]", "状态")),
        columnHead: box(find("main th", "跨项目")),
        stateHead: box(find("main th", "状态")),
        cell: box(main.querySelector("td[data-label='跨项目']")),
        cellTrigger: box(main.querySelector("td [aria-label^='跨项目关联：']")),
        marker: box(marker),
        markerIcon: box(marker?.querySelector("svg")),
        badge: box(
          main.querySelector(".board-card-badge:not([aria-label^='跨项目'])"),
        ),
        sectionTitle: box(find("main h2", "关联项目")),
        backTitle: box(find("main h2", "被关联")),
        goalTitle: box(find("main h2", "目标")),
        rows: [
          ...main.querySelectorAll("ul[aria-label='关联项目'] > li"),
          ...main.querySelectorAll("ul[aria-label='被关联'] > li"),
        ].map(box),
        tooltip: box(document.querySelector("[role=tooltip]")),
        menuLabel: box(
          document.querySelector("[role=listbox] [data-ui=menu-label]"),
        ),
        options: [
          ...document.querySelectorAll("[role=listbox] [role=option]"),
        ].map(box),
        separator: box(
          document.querySelector("[role=listbox] [data-ui=separator]"),
        ),
        panelTitle: box(find("main h2", "项目组")),
        newGroup: box(find("main button", "新建项目组")),
        table: box(main.querySelector("table[aria-label='项目组']")),
        groupLink: box(main.querySelector("table[aria-label='项目组'] button")),
        drawer: box(dialog),
        checkboxes: [
          ...(dialog?.querySelectorAll("[role=checkbox]") ?? []),
        ].map(box),
        save: box(find("[role=dialog] button", "保存")),
        error: box(dialog?.querySelector(".request-feedback-error")),
        focus: box(document.activeElement),
      };
    });
  const shoot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
  };
  const scene = async (name) => {
    await settle();
    const metrics = await measure();
    report.scenes[name] = metrics;
    assert.equal(
      metrics.scrollWidth,
      metrics.innerWidth,
      `${name}: horizontal overflow`,
    );
    await shoot(name);
  };
  let width;
  let theme;
  const open = async (hash, search = "", ready = "main") => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c1110${search}#${hash}`,
    });
    await until(`!!document.querySelector(${JSON.stringify(ready)})`);
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await settle();
  };
  const openSwitcher = async () => {
    if (width < 761) {
      await run(() =>
        document.querySelector("button[aria-label='打开导航']").click(),
      );
      await until("!!document.querySelector('.nav-drawer .project-switcher')");
    }
    await run(
      (s) => document.querySelector(`${s} [role=combobox]`).focus(),
      width < 761 ? ".nav-drawer .project-switcher" : "aside .project-switcher",
    );
    await press("ArrowDown", "ArrowDown", 40);
    await until("document.querySelectorAll('[role=option]').length === 7");
  };
  const click = (selector, text) =>
    run(
      (selector, text) =>
        [...document.querySelectorAll(selector)]
          .find((e) => e.textContent.trim().startsWith(text))
          .click(),
      selector,
      text,
    );
  const list = "/p/fnk-collab/cards?view=list";
  const board = "/p/fnk-collab/cards?view=board";
  const detail = "/p/fnk-collab/cards/C-12";
  const groups = "/p/fnk-collab/settings?tab=project-groups";
  for (width of [1440, 390])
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
      await open(list, "", "main table tbody tr");
      await scene(`list-${tag}`);
      await open(board, "", "main .board-card");
      await scene(`board-${tag}`);
      await open(detail, "", "main h1");
      await scene(`detail-${tag}`);
      await open(list, "", "main table tbody tr");
      await openSwitcher();
      await scene(`switcher-${tag}`);
      if (before) continue;
      // The hover list of C-12's 跨项目 cell, opened by keyboard focus.
      await open(list, "", "main td [aria-label^='跨项目关联：']");
      await run(() =>
        document.querySelector("main td [aria-label^='跨项目关联：']").focus(),
      );
      await until("!!document.querySelector('[role=tooltip]')");
      await scene(`list-tip-${tag}`);
      await open(board, "", "main [aria-label^='跨项目关联：']");
      await run(() =>
        document.querySelector("main [aria-label^='跨项目关联：']").focus(),
      );
      await until("!!document.querySelector('[role=tooltip]')");
      await scene(`board-tip-${tag}`);
      await open(detail, "?role=member", "main h1");
      await until("!!document.querySelector(\"ul[aria-label='关联项目']\")");
      await scene(`detail-member-${tag}`);
      await open(groups, "", "main table[aria-label='项目组']");
      await scene(`groups-${tag}`);
      await click("main table[aria-label='项目组'] button", "FNK");
      await until("!!document.querySelector('[role=dialog] [role=checkbox]')");
      await click("[role=dialog] label", "cardigan");
      await scene(`groups-drawer-${tag}`);
      await open(groups, "?save=fail", "main table[aria-label='项目组']");
      await click("main table[aria-label='项目组'] button", "FNK");
      await until("!!document.querySelector('[role=dialog] [role=checkbox]')");
      await click("[role=dialog] label", "cardigan");
      await click("[role=dialog] button", "保存");
      await until(
        "!!document.querySelector('[role=dialog] .request-feedback-error')",
      );
      await scene(`groups-failed-${tag}`);
      await open(groups, "?role=member", "main");
      await delay(200);
      assert.equal(
        await evaluate(
          "[...document.querySelectorAll('nav button')].some((b) => b.textContent.trim() === '项目组')",
        ),
        false,
        `member-${tag}: 项目组 shows for a member`,
      );
      await scene(`groups-member-${tag}`);
    }
  // Two screenshots of the same width and theme side by side (before | after).
  const pair = async (name, left, right) => {
    const images = await Promise.all(
      [left, right].map(async (file) =>
        (await readFile(file)).toString("base64"),
      ),
    );
    await send("Emulation.setDeviceMetricsOverride", {
      width: width * 2 + 16,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await run(
      async (images, gap) => {
        document.body.style.cssText = `margin:0;display:flex;gap:${gap}px;background:#888`;
        await Promise.all(
          images.map(
            (data) =>
              new Promise((done) => {
                const img = document.createElement("img");
                img.onload = done;
                img.src = `data:image/png;base64,${data}`;
                document.body.append(img);
              }),
          ),
        );
      },
      images,
      16,
    );
    await settle();
    await shoot(name);
  };
  if (pairDir)
    for (width of [1440, 390])
      for (theme of ["light", "dark"])
        for (const kind of ["list", "board", "detail", "switcher"]) {
          const tag = `${width}-${theme}`;
          const left = resolve(pairDir, `${kind}-${tag}.png`);
          if (existsSync(left))
            await pair(
              `pair-${kind}-${tag}`,
              left,
              resolve(output, `${kind}-${tag}.png`),
            );
        }
} finally {
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser?.close();
  await server.close();
}
