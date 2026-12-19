// C-1036: the card's “下一步” panel for decisions and human actions, before
// and after the minimal structure (one plain conclusion, the recommended
// option as the one emphasis button, the rest in a ⋯ menu, evidence folded).
// Synthetic data from c1036-fixture.tsx: approve Q-81 (C-60), choose Q-82
// with a fresh suggestion (C-61), completion review Q-83 with images, a file
// and criteria (C-62), action H-84 with two quick results (C-63), H-85
// without (C-64). No server or database. Page-skeleton browser flags,
// 1440×1000 and 390×1000 × light/dark, DPR 1.
//
// Both stages (before: the baseline commit's src/, C1036_BASELINE_REF):
//   list-*            the card list (the baseline page);
//   approve-* choose-* attach-* quick-* plain-*   each card's “下一步”.
// After only: choose-menu-* (⋯ open), choose-other-* (自己填写 typed),
//   attach-open-* (详细信息 expanded), approve-failed-* (refused, retry),
//   quick-menu-* (⋯ of the action).
// compare-*: before | after of every panel, and the card list | the changed
//   panel at the same width and theme, with the differing pixels.
// c1036-measurements.json: boxes, type, gaps, alignment and scroll widths.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c1036-capture.mjs <new dir>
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
  process.env.C1036_BASELINE_REF ?? "5e0e4028e2b7b562bdec2393c752ee9637a2b813";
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
function svg(id) {
  const hue = (Number(id.replace(/\D/g, "")) * 47) % 360;
  const cells = [];
  for (let x = 0; x < 5; x++)
    for (let y = 0; y < 5; y++)
      cells.push(
        `<rect x="${60 + x * 56}" y="${30 + y * 36}" width="52" height="32" fill="hsl(${hue} 45% ${70 - ((x + y) % 2) * 10}%)"/>`,
      );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="260" viewBox="0 0 400 260"><rect width="400" height="260" fill="hsl(${hue} 30% 92%)"/>${cells.join("")}<text x="200" y="245" font-family="sans-serif" font-size="16" text-anchor="middle" fill="#333">${id}</text></svg>`;
}
await mkdir(output);
const report = {
  baseline,
  subject: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  dirty: git("status", "--porcelain") !== "",
  data: "synthetic: decisions Q-81 approve (C-60), Q-82 choose with suggestion (C-61), Q-83 completion review with 3 images + 1 file + 3 criteria (C-62); actions H-84 with 2 quick results (C-63), H-85 without (C-64); card list of those 5 cards",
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
        name: "c1036-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const image = /^\/__c1036img\/([\w-]+)\.svg/.exec(req.url ?? "");
            if (image) {
              res.setHeader("Content-Type", "image/svg+xml");
              res.end(svg(image[1]));
              return;
            }
            if (!req.url?.startsWith("/__c1036")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c1036",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1036-fixture.tsx"></script></body></html>`,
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
    const shot = async (name, scroll, keep = false) => {
      if (!keep)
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
        url: `${server.resolvedUrls.local[0]}__c1036${query}#/p/p-1/${hash}`,
      });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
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
        const button = (e) => ({
          text: e.textContent.trim(),
          name: e.getAttribute("aria-label"),
          dataUi: e.dataset.ui ?? null,
          variant: [...e.classList].find((c) => /^ui-button-(?!label)/.test(c)),
          ...rect(e),
          font: font(e),
          paddingInline: getComputedStyle(e).paddingInlineStart,
          disabled: e.disabled,
        });
        const root = scope ? document.querySelector(scope) : null;
        const attach = root?.querySelector(".ui-file-attach");
        const fields = root
          ? [...root.querySelectorAll("textarea")].map((t) => {
              const label =
                t.closest("label") ??
                root.querySelector(`label[for="${t.id}"]`);
              return {
                name: t.getAttribute("aria-label"),
                ...rect(t),
                font: font(t),
                label: label && {
                  text: label.firstChild?.textContent?.trim(),
                  ...rect(label),
                  font: font(label),
                },
                value: t.value,
              };
            })
          : [];
        const alertIn = (el) =>
          el
            ? [...el.querySelectorAll("[role=alert], [role=status]")]
                .map((e) => e.textContent.trim())
                .filter(Boolean)
                .join(" | ")
            : null;
        const toolbar = document.querySelector(".cards-page-actions button");
        const menu = document.querySelector("[role=menu]");
        const q = (s) => (root ? root.querySelector(s) : null);
        const summaryEl = q("details > summary");
        return {
          viewport: { width: innerWidth, height: innerHeight },
          scope: root && {
            selector: scope,
            ...rect(root),
            buttons: [
              ...root.querySelectorAll(
                "button[data-ui=button], a[data-ui=button]",
              ),
            ]
              .filter((b) => b.offsetParent)
              .map(button),
            nextActions: [
              ...(root.querySelectorAll(
                "[data-next-actions] [data-ui='button']",
              ) ?? []),
            ].map(button),
            fields,
            attach: attach && {
              ...rect(attach),
              picker: button(attach.querySelector("button")),
              chips: [...attach.querySelectorAll(".ui-file-chip")].map((c) => ({
                text: c.textContent,
                ...rect(c),
                font: font(c),
              })),
              problems: [
                ...attach.querySelectorAll(".ui-file-problems li"),
              ].map((p) => p.textContent),
              leftVsField: fields.length
                ? Math.round(
                    attach.getBoundingClientRect().x -
                      root.querySelector("textarea").getBoundingClientRect().x,
                  )
                : null,
              gapBelowField: fields.length
                ? Math.round(
                    attach.getBoundingClientRect().y -
                      [...root.querySelectorAll("textarea")]
                        .at(-1)
                        .getBoundingClientRect().bottom,
                  )
                : null,
            },
            feedback: alertIn(root),
          },
          toolbarControl: toolbar && { ...rect(toolbar), font: font(toolbar) },
          panelParts: root && {
            title: q("h2") && { ...rect(q("h2")), font: font(q("h2")) },
            question: q("section[aria-label^='拍板内容'] > p") && {
              text: q("section[aria-label^='拍板内容'] > p").textContent,
              ...rect(q("section[aria-label^='拍板内容'] > p")),
              font: font(q("section[aria-label^='拍板内容'] > p")),
            },
            summary: q(".plain-summary") && {
              ...rect(q(".plain-summary")),
              font: font(q(".plain-summary dd")),
            },
            details: summaryEl && {
              text: summaryEl.textContent,
              open: summaryEl.parentElement.open,
              ...rect(summaryEl),
              font: font(summaryEl),
            },
            actionsBox:
              q("[data-next-actions]") && rect(q("[data-next-actions]")),
            textareas: root.querySelectorAll("textarea").length,
            radios: root.querySelectorAll("input[type=radio]").length,
            emphasis: root.querySelectorAll(".ui-button-emphasis").length,
            panelScrollWidth: root.scrollWidth,
            panelClientWidth: root.clientWidth,
          },
          menu: menu && {
            ...rect(menu),
            items: [...menu.querySelectorAll("[role=menuitem]")].map((i) => ({
              text: i.textContent,
              ...rect(i),
              font: font(i),
            })),
          },
          overflow: {
            pageScrollWidth: document.documentElement.scrollWidth,
            page: document.documentElement.scrollWidth > innerWidth,
          },
        };
      }, scope ?? null);
    // A row or the panel is scrolled to the top of the viewport first.
    const record = async (name, scope, keep = false) => {
      if (!keep)
        await run((scope) => {
          window.scrollTo(0, 0);
          if (scope)
            document.querySelector(scope)?.scrollIntoView({ block: "start" });
        }, scope ?? null);
      const m = await measure(scope);
      report.shots.push({ name, stage, ...m });
      if (m.overflow.page) problems.push(`${name}: page scrolls sideways`);
      await shot(name, scope, keep);
    };
    // A real pointer press on an element's centre (Radix opens on pointerdown).
    const press = async (selector) => {
      const box = await run((selector) => {
        const e = document.querySelector(selector);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, selector);
      assert(box, `missing ${selector}`);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          type,
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: type === "mouseMoved" ? 0 : 1,
        });
      await settle();
    };
    const menuItem = (text) =>
      run((text) => {
        const items = [...document.querySelectorAll("[role=menuitem]")];
        const i = items.findIndex((e) => e.textContent.startsWith(text));
        if (i < 0) return null;
        items.forEach((e, n) => {
          e.dataset.c1036 = n === i ? "pick" : "";
        });
        return true;
      }, text);
    const panel = 'section[aria-label="下一步"]';
    const more = `${panel} [data-next-actions] button[aria-label="其它选项"]`;
    const pages = [
      ["approve", "C-60"],
      ["choose", "C-61"],
      ["attach", "C-62"],
      ["quick", "C-63"],
      ["plain", "C-64"],
    ];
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
        for (const [page, id] of pages) {
          await openCard(theme, id);
          await record(`${page}-${stage}-${tag}.png`, panel);
        }
        if (stage === "before") continue;
        await run(() => sessionStorage.clear());
        // The ⋯ menu of a decision with a recommendation, open.
        await openCard(theme, "C-61");
        await run(
          (p) => document.querySelector(p).scrollIntoView({ block: "start" }),
          panel,
        );
        await press(more);
        await until("!!document.querySelector('[role=menu]')");
        await delay(200);
        await record(`choose-menu-${tag}.png`, panel, true);
        // 其他（自己填写）: the required box, typed, with 提交 and 取消.
        await menuItem("其他（自己填写）");
        await press("[data-c1036=pick]");
        await until(`!!document.querySelector('${panel} textarea')`);
        await type(`${panel} textarea`, "保留芯片，但折叠到“显示”里");
        await record(`choose-other-${tag}.png`, panel);
        await run(() => sessionStorage.clear());
        // 详细信息 of the completion review, expanded.
        await openCard(theme, "C-62");
        await pick(`${panel} details > summary`);
        await until(
          `document.querySelector('${panel} details')?.open === true`,
        );
        await record(`attach-open-${tag}.png`, panel);
        // A refused answer: the reason in the panel, the button for a retry.
        await openCard(theme, "C-60", "?answer=fail");
        await pick(`${panel} [data-next-actions] .ui-button-emphasis`);
        await until(`!!document.querySelector('${panel} [role=alert]')`);
        await record(`approve-failed-${tag}.png`, panel);
        // The action's ⋯ menu.
        await openCard(theme, "C-63");
        await run(
          (p) => document.querySelector(p).scrollIntoView({ block: "start" }),
          panel,
        );
        await press(more);
        await until("!!document.querySelector('[role=menu]')");
        await delay(200);
        await record(`quick-menu-${tag}.png`, panel, true);
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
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
      for (const page of [
        "approve",
        "choose",
        "attach",
        "quick",
        "plain",
        "list",
      ])
        pairs.push([
          `${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of ["approve", "choose", "attach", "quick", "plain"])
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
  resolve(output, "c1036-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c1036-measurements.json");
assert.deepEqual(problems, [], "layout problems");
