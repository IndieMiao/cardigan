// C-941: pasted images and dropped files in the decision supplement, the
// human action result and the 新建需求 description, on synthetic data from
// c941-fixture.tsx (Q-71 on C-48; H-62 on C-49; the story template). No
// server or database. Page-skeleton browser flags, 1440×1000 and 390×1000 ×
// light/dark, DPR 1. Pastes and drops are dispatched in the page with a
// DataTransfer holding synthetic files.
//
// Both stages (before: the baseline commit's src/, C941_BASELINE_REF):
//   list-*            the card list (the baseline page);
//   needs-decision-*  Needs You “待拍板”, Q-71 unfolded;
//   needs-plain-*     “待你执行”, H-62 unfolded;
//   card-decision-*   C-48's “下一步” (Q-71);
//   card-plain-*      C-49's “下一步” (H-62);
//   create-*          the 新建需求 dialog.
// After only: needs-decision-dragging (a file held over the supplement),
//   needs-decision-pasted (a screenshot pasted), needs-plain-dropped (a log
//   and an over-limit image dropped: one taken, one refused),
//   card-decision-pasted, card-plain-dropped, create-dropped.
// compare-*: before | after of every page, and the card list | the changed
//   page at the same width and theme, with the differing pixels.
// c941-measurements.json: boxes, type, placeholders, outline, scroll widths.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c941-capture.mjs <new dir>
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
  process.env.C941_BASELINE_REF ?? "dda089bb7153aa00efa357c501cbd585494ec174";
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
  data: "synthetic: Needs You with decision Q-71 (C-48) and 2 owner actions (H-61 with 2 quick results on C-50, H-62 without on C-49); card list of those 3 cards; the story template; upload limit 10 MiB",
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
        name: "c941-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c941")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c941",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c941-fixture.tsx"></script></body></html>`,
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
        url: `${server.resolvedUrls.local[0]}__c941${query}#/p/p-1/${hash}`,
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
            Object.getPrototypeOf(field),
            "value",
          ).set;
          set.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        },
        selector,
        value,
      );
    // C-941: `paste`, `drag` (held over, not dropped) or `drop` synthetic
    // files ([name, type, bytes]) on the field, as the browser sends them.
    const give = (selector, kind, names) =>
      run(
        (selector, kind, names) => {
          const field = document.querySelector(selector);
          const files = new DataTransfer();
          for (const [name, type, bytes] of names)
            files.items.add(
              new File([bytes ? new Uint8Array(bytes) : "synthetic"], name, {
                type,
              }),
            );
          if (kind === "paste")
            field.dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: files,
                bubbles: true,
                cancelable: true,
              }),
            );
          else
            for (const type of kind === "drag"
              ? ["dragenter", "dragover"]
              : ["dragenter", "dragover", "drop"])
              field.dispatchEvent(
                new DragEvent(type, {
                  dataTransfer: files,
                  bubbles: true,
                  cancelable: true,
                }),
              );
        },
        selector,
        kind,
        names,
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
                placeholder: t.placeholder,
                placeholderColor: getComputedStyle(t, "::placeholder").color,
                dropTarget: t.classList.contains("ui-drop-target"),
                dragging: t.hasAttribute("data-dragging"),
                outline: `${getComputedStyle(t).outlineStyle} ${getComputedStyle(t).outlineWidth} ${getComputedStyle(t).outlineOffset}`,
                scrollWidth: t.scrollWidth,
                clientWidth: t.clientWidth,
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
            chips: [...root.querySelectorAll(".ui-file-chip")].map((c) => ({
              text: c.textContent,
              ...rect(c),
            })),
            problems: [...root.querySelectorAll(".ui-file-problems li")].map(
              (p) => p.textContent,
            ),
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
          overflow: {
            pageScrollWidth: document.documentElement.scrollWidth,
            page: document.documentElement.scrollWidth > innerWidth,
          },
        };
      }, scope ?? null);
    // A row or the panel is scrolled to the top of the viewport first.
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
    const dialog = "[role=dialog]";
    const row = (label) => `article[aria-label="${label}"]`;
    const openCreate = async (theme) => {
      await open(
        "cards?view=list",
        "!!document.querySelector('.card-table, .card-records')",
        theme,
      );
      await run(() =>
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent.trim() === "新建需求")
          .click(),
      );
      await until(
        `!!document.querySelector('${dialog} textarea[name=goal]') && !document.querySelector('${dialog} button[type=submit]').disabled`,
      );
      await settle();
    };
    const png = ["现场截图.png", "image/png"];
    const log = ["run.log", "text/plain"];
    const big = ["整屏录制.png", "image/png", 10 * 1024 * 1024 + 1];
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
        await openNeeds(theme, "decision", "拍板 Q-71");
        await record(`needs-decision-${stage}-${tag}.png`, row("拍板 Q-71"));
        await openNeeds(theme, "action", "执行 H-62");
        await record(`needs-plain-${stage}-${tag}.png`, row("执行 H-62"));
        await openCard(theme, "C-48");
        await record(`card-decision-${stage}-${tag}.png`, panel);
        await openCard(theme, "C-49");
        await record(`card-plain-${stage}-${tag}.png`, panel);
        await openCreate(theme);
        await record(`create-${stage}-${tag}.png`, dialog);
        if (stage === "before") continue;
        // A file held over the supplement outlines it.
        await openNeeds(theme, "decision", "拍板 Q-71");
        await give(`${row("拍板 Q-71")} textarea`, "drag", [png]);
        await until(
          `document.querySelector('${row("拍板 Q-71")} textarea').hasAttribute('data-dragging')`,
        );
        await record(`needs-decision-dragging-${tag}.png`, row("拍板 Q-71"));
        // A pasted screenshot joins the decision's files.
        await openNeeds(theme, "decision", "拍板 Q-71");
        await pick(`${row("拍板 Q-71")} input[type=radio][value=top]`);
        await type(`${row("拍板 Q-71")} textarea`, "顶部更显眼，见截图");
        await give(`${row("拍板 Q-71")} textarea`, "paste", [png]);
        await until(
          `document.querySelectorAll('${row("拍板 Q-71")} .ui-file-chip').length === 1 && !document.querySelector('${row("拍板 Q-71")} button[type=submit]').disabled`,
        );
        await record(`needs-decision-pasted-${tag}.png`, row("拍板 Q-71"));
        // Dropped on the result: the log is taken, the over-limit image is
        // refused as the button refuses it.
        await openNeeds(theme, "action", "执行 H-62");
        await type(`${row("执行 H-62")} textarea`, "账号 qa-readonly 已创建");
        await give(`${row("执行 H-62")} textarea`, "drop", [log, big]);
        await until(
          `document.querySelectorAll('${row("执行 H-62")} .ui-file-chip').length === 1 && !!document.querySelector('${row("执行 H-62")} .ui-file-problems li') && !document.querySelector('${row("执行 H-62")} button[type=submit]').disabled`,
        );
        await record(`needs-plain-dropped-${tag}.png`, row("执行 H-62"));
        await openCard(theme, "C-48");
        await pick(`${panel} input[type=radio][value=top]`);
        await type(`${panel} textarea`, "顶部更显眼，见截图");
        await give(`${panel} textarea`, "paste", [png]);
        await until(
          `document.querySelectorAll('${panel} .ui-file-chip').length === 1 && !document.querySelector('${panel} [data-next-actions] button').disabled`,
        );
        await record(`card-decision-pasted-${tag}.png`, panel);
        await openCard(theme, "C-49");
        await type(`${panel} textarea`, "账号 qa-readonly 已创建");
        await give(`${panel} textarea`, "drop", [log]);
        await until(
          `document.querySelectorAll('${panel} .ui-file-chip').length === 1 && !document.querySelector('${panel} [data-next-actions] button').disabled`,
        );
        await record(`card-plain-dropped-${tag}.png`, panel);
        await openCreate(theme);
        await type(`${dialog} input[name=title]`, "导出周报");
        await type(
          `${dialog} textarea[name=goal]`,
          "希望每周导出一次，样例见附件",
        );
        await give(`${dialog} textarea[name=goal]`, "paste", [png]);
        await give(`${dialog} textarea[name=goal]`, "drop", [log, big]);
        await until(
          `document.querySelectorAll('${dialog} .ui-file-chip').length === 2 && !!document.querySelector('${dialog} .ui-file-problems li')`,
        );
        await record(`create-dropped-${tag}.png`, dialog);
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
        "needs-decision",
        "needs-plain",
        "card-decision",
        "card-plain",
        "create",
        "list",
      ])
        pairs.push([
          `${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      for (const page of [
        "needs-decision-pasted",
        "needs-plain-dropped",
        "card-decision-pasted",
        "card-plain-dropped",
        "create-dropped",
      ])
        pairs.push([
          `list-${page}-${t}`,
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
  resolve(output, "c941-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c941-measurements.json");
assert.deepEqual(problems, [], "layout problems");
