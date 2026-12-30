import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

// C-1105 evidence: the cards page with the project switcher (wide sidebar;
// at 390 the navigation drawer), its open list of seven projects, and the
// owner's icon picker (open, saving, failed, saved), plus a member's
// sidebar. Synthetic fixture only (c1105-fixture.tsx): no backend, live
// data or real account. `--before` captures the shell before this card from
// the same fixture; `--pair <before-dir>` adds before|after images of the
// same width and theme.
// Usage: node c1105-capture.mjs <output-dir> [--before] [--pair <dir>]
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c1105");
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
      name: "c1105-fixture",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (!request.url?.startsWith("/__c1105")) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(
              "/__c1105",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cardigan</title></head><body><div id="root"></div><script type="module" src="/test-support/c1105-fixture.tsx"></script></body></html>`,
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
            32,
          ),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
        };
      };
      const scope =
        document.querySelector(".nav-drawer") ??
        document.querySelector("aside");
      const switcher = scope?.querySelector(".project-switcher");
      const trigger = switcher?.querySelector("[role=combobox]");
      const edit = switcher?.querySelector("button[aria-label='更改项目图标']");
      const panel = document.querySelector("[data-ui=popover][role=dialog]");
      const choices = [
        ...(panel?.querySelectorAll("fieldset button") ?? []),
      ].map((b) => b.getBoundingClientRect());
      const listbox = document.querySelector("[role=listbox]");
      return {
        title: document.title,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        label: box(switcher?.querySelector("span")),
        trigger: box(trigger),
        edit: box(edit),
        gap:
          trigger && edit
            ? Math.round(
                (edit.getBoundingClientRect().left -
                  trigger.getBoundingClientRect().right) *
                  10,
              ) / 10
            : null,
        nav: box(scope?.querySelector(".nav-item")),
        options: [...(listbox?.querySelectorAll("[role=option]") ?? [])].map(
          box,
        ),
        panel: box(panel),
        panelInViewport: panel
          ? (() => {
              const r = panel.getBoundingClientRect();
              return r.left >= 0 && r.right <= innerWidth && r.top >= 0;
            })()
          : null,
        input: box(panel?.querySelector("input")),
        inputDisabled:
          panel?.querySelector("input")?.getAttribute("aria-disabled") ?? null,
        choice: box(panel?.querySelector("fieldset button")),
        pressed: box(panel?.querySelector("fieldset [aria-pressed=true]")),
        choiceColumns: new Set(choices.map((r) => Math.round(r.left))).size,
        choiceRows: new Set(choices.map((r) => Math.round(r.top))).size,
        choiceGap:
          choices.length > 1
            ? Math.round((choices[1].left - choices[0].right) * 10) / 10
            : null,
        restore: box(
          [...(panel?.querySelectorAll("button") ?? [])].find(
            (b) => b.textContent.trim() === "恢复默认",
          ),
        ),
        restoreDisabled:
          [...(panel?.querySelectorAll("button") ?? [])]
            .find((b) => b.textContent.trim() === "恢复默认")
            ?.matches(":disabled, [aria-disabled=true]") ?? null,
        feedback: box(panel?.querySelector(".request-feedback span")),
        pageAlert: box(
          [...document.querySelectorAll(".request-feedback-error")].find(
            (e) => !panel?.contains(e),
          ),
        ),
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
  const open = async (search = "") => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c1105${search}#/p/p-1/cards?view=list`,
    });
    await until(
      "!!document.querySelector('main table tbody tr') && !!document.querySelector('.project-switcher [role=combobox]')",
    );
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    if (width < 761) {
      await run(() =>
        document.querySelector("button[aria-label='打开导航']").click(),
      );
      await until("!!document.querySelector('.nav-drawer .project-switcher')");
    }
    if (!before && !search.includes("member"))
      await until(
        "!!document.querySelector(\"button[aria-label='更改项目图标']\")",
      );
    await settle();
  };
  const scope = () =>
    width < 761 ? ".nav-drawer .project-switcher" : "aside .project-switcher";
  const openMenu = async () => {
    await run(
      (s) => document.querySelector(`${s} [role=combobox]`).focus(),
      scope(),
    );
    await press("ArrowDown", "ArrowDown", 40);
    await until("document.querySelectorAll('[role=option]').length === 7");
  };
  const openPicker = async () => {
    await run(
      (s) =>
        document
          .querySelector(`${s} button[aria-label='更改项目图标']`)
          .click(),
      scope(),
    );
    await until("!!document.querySelector('[data-ui=popover][role=dialog]')");
  };
  const choose = (emoji) =>
    run(
      (emoji) =>
        [
          ...document.querySelectorAll(
            "[data-ui=popover][role=dialog] fieldset button",
          ),
        ]
          .find((b) => b.textContent.trim() === emoji)
          .click(),
      emoji,
    );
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
      await open();
      await scene(`cards-${tag}`);
      await openMenu();
      await scene(`menu-${tag}`);
      if (before) continue;
      await open();
      await openPicker();
      await scene(`picker-${tag}`);
      await open("?save=hold");
      await openPicker();
      await choose("🚀");
      await until(
        "document.querySelector('[data-ui=popover][role=dialog] input')?.getAttribute('aria-disabled') === 'true'",
      );
      await scene(`saving-${tag}`);
      await open("?save=fail");
      await openPicker();
      await choose("🚀");
      await until(
        "!!document.querySelector('[data-ui=popover][role=dialog] .request-feedback-error')",
      );
      await scene(`failed-${tag}`);
      await open();
      await openPicker();
      await choose("🚀");
      await until(
        "!document.querySelector('[data-ui=popover]') && document.title.startsWith('🚀')",
      );
      await scene(`saved-${tag}`);
      await open("?role=member");
      await delay(200);
      assert.equal(
        await evaluate(
          "!!document.querySelector(\"button[aria-label='更改项目图标']\")",
        ),
        false,
        `member-${tag}: the picker shows for a member`,
      );
      await scene(`member-${tag}`);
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
        for (const kind of ["cards", "menu"]) {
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
