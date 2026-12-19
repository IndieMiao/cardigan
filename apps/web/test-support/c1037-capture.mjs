// C-1037: the Needs You merge confirmation with one main button, before and
// after, from the synthetic c1037-fixture.tsx (ready, failed check, fresh
// suggestion, PM-held), 1440×1000 and 390×1000, light and dark, plus the card
// list (the baseline page) at the same width and theme. After the change it
// also opens the ⋯ menu, the 暂不合并 dialog with no reason yet, and a
// refused 确认合并. Same browser flags as the page-skeleton check.
//
// `--before` loads apps/web/src from C1037_BASELINE_REF (default: the merge
// base with origin/main); the fixture is shared. Each row screenshot covers
// the whole page height. Each shot records the expanded row's visible buttons
// (text, variant, box, font), inputs, the menu items, the blocked reason and
// horizontal overflow.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c1037-capture.mjs <new dir> [--before]
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c1037-capture.mjs --compose <before dir> <after dir> <new dir>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const flags = [
  "--run-all-compositor-stages-before-draw",
  "--disable-new-content-rendering-timeout",
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
  "--disable-partial-raster",
  "--disable-gpu",
  "--disable-skia-runtime-opts",
  "--force-color-profile=srgb",
  "--num-raster-threads=1",
];
const cases = ["ready", "failed", "suggested", "pm"];
const root = fileURLToPath(new URL("../", import.meta.url));

if (process.argv[2] === "--compose") await compose(...process.argv.slice(3));
else await capture(process.argv[2], process.argv.includes("--before"));

function git(...args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function capture(outArg, before) {
  assert(outArg, "Pass a new output directory");
  const output = resolve(outArg);
  const baseline =
    process.env.C1037_BASELINE_REF ?? git("merge-base", "HEAD", "origin/main");
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "c1037-fixture",
        enforce: "pre",
        load(id) {
          const file = id.split("?")[0];
          if (!before || !file.startsWith(`${root}src/`)) return;
          const relative = file.slice(root.length);
          if (!/\.(tsx?|css)$/.test(relative)) return;
          try {
            return execFileSync(
              "git",
              ["show", `${baseline}:apps/web/${relative}`],
              {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
          } catch {
            return;
          }
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c1037")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c1037",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1037-fixture.tsx"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
  });
  let browser;
  const report = {
    before,
    source: before
      ? { ref: baseline, sha: git("rev-parse", baseline) }
      : {
          head: git("rev-parse", "HEAD"),
          tree: git("rev-parse", "HEAD^{tree}"),
          dirty: git("status", "--porcelain", "--", ".") !== "",
        },
    shots: [],
  };
  try {
    await mkdir(output);
    await server.listen();
    browser = await chromium({ args: flags });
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
    let viewport = { width: 1440, height: 1000 };
    const shot = async (name, full = false) => {
      await settle();
      await delay(250);
      const height = full
        ? await run(() =>
            Math.max(
              document.documentElement.scrollHeight,
              ...[...document.querySelectorAll("*")]
                .filter((e) => e.scrollHeight > e.clientHeight + 1)
                .filter((e) =>
                  /(auto|scroll)/.test(getComputedStyle(e).overflowY),
                )
                .map((e) => e.scrollHeight),
            ),
          )
        : viewport.height;
      if (height > viewport.height)
        await send("Emulation.setDeviceMetricsOverride", {
          ...viewport,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
      await settle();
      await delay(150);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      if (height > viewport.height)
        await send("Emulation.setDeviceMetricsOverride", {
          ...viewport,
          deviceScaleFactor: 1,
          mobile: false,
        });
      console.log(`Captured ${name}`);
    };
    const open = async (query, hash, ready, theme) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${server.resolvedUrls.local[0]}__c1037${query}#/p/p-1/${hash}`,
      });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await settle();
    };
    /** A real pointer click at the centre of the first visible match. */
    const click = async (selector, text) => {
      const point = await run(
        (selector, text) => {
          const e = [...document.querySelectorAll(selector)].find(
            (e) =>
              e.getClientRects().length &&
              (!text ||
                (e.getAttribute("aria-label") ?? e.textContent.trim()) ===
                  text),
          );
          if (!e) return null;
          e.scrollIntoView({ block: "nearest" });
          const r = e.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        },
        selector,
        text,
      );
      assert(point, `${selector} ${text ?? ""}`);
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          type,
          ...point,
          button: "left",
          clickCount: 1,
        });
      await settle();
    };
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
          };
        };
        const font = (e) => {
          if (!e) return null;
          const s = getComputedStyle(e);
          return `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`;
        };
        const visible = (e) =>
          e.getClientRects().length > 0 &&
          getComputedStyle(e).visibility !== "hidden" &&
          !e.closest("details:not([open]) > :not(summary)");
        const article = document.querySelector("article[data-needs-row]");
        const body = article?.querySelector("[data-needs-row-body]");
        const buttons = body
          ? [...body.querySelectorAll("button")].filter(visible).map((e) => ({
              text: e.getAttribute("aria-label") ?? e.textContent.trim(),
              variant:
                [...e.classList].find(
                  (c) => c.startsWith("ui-button-") && c !== "ui-button-label",
                ) ?? e.className,
              disabled: e.disabled,
              ...rect(e),
              font: font(e),
            }))
          : [];
        const inputs = body
          ? [...body.querySelectorAll("input, textarea, select")]
              .filter(visible)
              .map((e) => e.getAttribute("aria-label") ?? e.type)
          : [];
        const summaries = body
          ? [...body.querySelectorAll("summary")]
              .filter(visible)
              .map((e) => e.textContent.trim())
          : [];
        const reason = body?.querySelector("[aria-label='合并前置条件']");
        const menu = document.querySelector("[role=menu]");
        const dialog = document.querySelector(
          "[role=dialog][data-ui=dialog], [role=alertdialog][data-ui=dialog]",
        );
        const head = article?.querySelector("[data-needs-row-action] button");
        const title = document.querySelector("h1");
        return {
          viewport: { width: innerWidth, height: innerHeight },
          pageTitle: title && { ...rect(title), font: font(title) },
          rowAction: head && { ...rect(head), font: font(head) },
          buttons,
          inputs,
          summaries,
          reason: reason && {
            text: reason.textContent.trim(),
            visible: visible(reason) && !reason.matches(".visually-hidden"),
            font: font(reason),
          },
          menu: menu && {
            ...rect(menu),
            items: [...menu.querySelectorAll("[role=menuitem]")].map((e) => ({
              text: e.textContent.trim(),
              disabled: e.hasAttribute("data-disabled"),
              height: Math.round(e.getBoundingClientRect().height),
            })),
          },
          dialog: dialog && {
            ...rect(dialog),
            title: dialog.querySelector("h2")?.textContent,
            buttons: [...dialog.querySelectorAll("button")]
              .filter(visible)
              .map((e) => ({
                text: e.getAttribute("aria-label") ?? e.textContent.trim(),
                disabled: e.disabled,
                ...rect(e),
              })),
          },
          alert: [...document.querySelectorAll("[role=alert]")]
            .filter(visible)
            .map((e) => e.textContent.trim()),
          overflow: {
            page: document.documentElement.scrollWidth > innerWidth,
            pageScrollWidth: document.documentElement.scrollWidth,
          },
        };
      });
    const record = async (name, steps, full = true) => {
      report.shots.push({ name, steps, ...(await measure()) });
      await shot(name, full);
    };
    const rowReady =
      "!!document.querySelector('article[data-needs-row] [data-needs-row-action] button')";
    const openRow = async () => {
      await click("[data-needs-row-action] button");
      await until(
        "!!document.querySelector('article[data-needs-row][data-open]')",
      );
      await settle();
      // “处理” focuses the first usable action; its tooltip would cover the
      // status line, so the row is shot without focus (both versions).
      await run(() => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
      });
    };
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        viewport = { width, height: 1000 };
        await send("Emulation.setDeviceMetricsOverride", {
          ...viewport,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        const suffix = `${width}-${theme}.png`;
        await open(
          "",
          "cards?view=list",
          "!!document.querySelector('.card-table, .card-records')",
          theme,
        );
        report.shots.push({
          name: `list-${suffix}`,
          steps: ["卡片页列表"],
          ...(await measure()),
        });
        await shot(`list-${suffix}`);
        for (const scenario of cases) {
          await open(`?case=${scenario}`, "needs-you", rowReady, theme);
          await openRow();
          await record(`needs-${scenario}-${suffix}`, [
            `Needs You 合并确认（${scenario}）`,
            "点“处理”展开",
          ]);
        }
        if (before) continue;
        for (const scenario of ["ready", "failed"]) {
          await open(`?case=${scenario}`, "needs-you", rowReady, theme);
          await openRow();
          await click("button[aria-label='更多合并操作']");
          await until("!!document.querySelector('[role=menu]')");
          await record(
            `menu-${scenario}-${suffix}`,
            [`合并确认（${scenario}）`, "展开", "点 ⋯"],
            false,
          );
        }
        await open("?case=ready", "needs-you", rowReady, theme);
        await openRow();
        await click("button[aria-label='更多合并操作']");
        await until("!!document.querySelector('[role=menu]')");
        await click("[role=menuitem]", "暂不合并…");
        await until(
          "!!document.querySelector('[role=dialog][data-ui=dialog]')",
        );
        await record(
          `dialog-hold-${suffix}`,
          ["合并确认（ready）", "展开", "⋯ → 暂不合并…（未填原因）"],
          false,
        );
        await open("?case=ready&fail", "needs-you", rowReady, theme);
        await openRow();
        await click("button", "确认合并");
        await until("!!document.querySelector('[role=alert]')");
        await record(`refused-${suffix}`, [
          "合并确认（ready，写入被拒）",
          "展开",
          "点“确认合并”",
        ]);
      }
    await writeFile(
      resolve(output, "c1037-measurements.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  } finally {
    await browser?.close();
    await server.close();
  }
}

async function compose(beforeArg, afterArg, outArg) {
  assert(beforeArg && afterArg && outArg, "Pass before, after and new dirs");
  const [beforeDir, afterDir, output] = [beforeArg, afterArg, outArg].map((p) =>
    resolve(p),
  );
  await mkdir(output);
  const browser = await chromium({ args: flags });
  try {
    const { send } = browser;
    const pair = async (left, right, labels, name) => {
      const images = await Promise.all(
        [left, right].map(async (p) => (await readFile(p)).toString("base64")),
      );
      const size = images.map((data) => {
        const buffer = Buffer.from(data, "base64");
        return {
          width: buffer.readUInt32BE(16),
          height: buffer.readUInt32BE(20),
        };
      });
      const width = size[0].width + size[1].width + 24;
      const height = Math.max(size[0].height, size[1].height) + 28;
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const { frameTree } = await send("Page.getFrameTree");
      await send("Page.setDocumentContent", {
        frameId: frameTree.frame.id,
        html: `<body style="margin:0;background:#888;font:13px sans-serif;display:flex;gap:24px;align-items:flex-start">${images
          .map(
            (data, i) =>
              `<figure style="margin:0"><figcaption style="height:28px;line-height:28px;color:#fff">${labels[i]}</figcaption><img style="display:block" src="data:image/png;base64,${data}"></figure>`,
          )
          .join("")}</body>`,
      });
      await delay(300);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      console.log(`Composed ${name}`);
    };
    const after = (await readdir(afterDir)).filter((f) => f.endsWith(".png"));
    const before = new Set(await readdir(beforeDir));
    for (const file of after) {
      if (file.startsWith("list-")) continue;
      const suffix = file.match(/(\d+-(?:light|dark)\.png)$/)?.[1];
      if (before.has(file))
        await pair(
          resolve(beforeDir, file),
          resolve(afterDir, file),
          ["改前", "改后"],
          `before-after-${file}`,
        );
      if (suffix && file.startsWith("needs-"))
        await pair(
          resolve(afterDir, `list-${suffix}`),
          resolve(afterDir, file),
          ["基准：卡片页", "改后"],
          `baseline-${file}`,
        );
    }
  } finally {
    await browser.close();
  }
}
