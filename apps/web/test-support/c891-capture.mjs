// C-891: quick result buttons on a human action, on synthetic data from
// c891-fixture.tsx (H-61 with two quick results, H-62 without; card C-48
// waiting on H-61). No server or database. Page-skeleton browser flags,
// 1440×1000 and 390×1000 × light/dark, DPR 1. Text fields are blurred and
// the page scrolled to the top before each shot.
//
// Both stages (before: the baseline commit's src/, C891_BASELINE_REF):
//   list-*        the card list (the baseline page);
//   needs-*       Needs You “待你执行”, H-61 unfolded;
//   plain-*       the same tab, H-62 (no quick results) unfolded;
//   card-*        C-48's detail with the “下一步” panel.
// After only: needs-pending-* (an option clicked, the request never answers),
//   needs-failed-* (refused: the reason in the row, the action stays),
//   needs-done-* (accepted: the list read again without H-61),
//   card-failed-*, card-done-*.
// compare-*: before | after of needs, plain and card, and the card list |
//   the changed page at the same width and theme, with the differing pixels.
// c891-measurements.json: boxes, type, gaps, alignment and scroll widths.
//
// CHROMIUM_PATH=<chrome> node apps/web/test-support/c891-capture.mjs <new dir>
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
  process.env.C891_BASELINE_REF ?? "7ab7244e011df12f982a5c0c9b2c08a124ac4226";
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
  data: "synthetic: Needs You 待你执行 with 2 owner actions (H-61 with 2 quick results, H-62 without); card C-48 waiting on H-61; card list with C-48 only",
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
        name: "c891-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c891")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c891",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c891-fixture.tsx"></script></body></html>`,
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
        url: `${server.resolvedUrls.local[0]}__c891${query}#/p/p-1/${hash}`,
      });
      await until(ready);
      await evaluate("document.fonts.ready.then(() => true)");
      await run((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await settle();
    };
    const clickName = (name) =>
      run((name) => {
        const el = [...document.querySelectorAll("button, a")].find(
          (e) =>
            (e.getAttribute("aria-label") ?? e.textContent.trim()) === name,
        );
        if (!el) throw new Error(`No control “${name}”`);
        el.click();
      }, name);
    const openNeeds = async (theme, unfold, query = "") => {
      await open(
        "needs-you",
        "!!document.querySelector('[role=tab]:not([disabled])')",
        theme,
        query,
      );
      await run(() => {
        const tab = [...document.querySelectorAll("[role=tab]")].find((t) =>
          t.textContent.startsWith("待你执行"),
        );
        tab.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0 }),
        );
        tab.click();
      });
      await until(
        `!!document.querySelector('[role=tabpanel]:not([hidden]) article[aria-label="执行 ${unfold}"]')`,
      );
      await run((id) => {
        document
          .querySelector(
            `[role=tabpanel]:not([hidden]) article[aria-label="执行 ${id}"] [data-needs-row-toggle]`,
          )
          .click();
      }, unfold);
      await until(
        `document.querySelector('article[aria-label="执行 ${unfold}"] [data-needs-row-toggle]')?.getAttribute('aria-expanded') === 'true'`,
      );
      await settle();
    };
    const openCard = (theme, query = "") =>
      open(
        "cards/C-48",
        "!!document.querySelector('section[aria-label=\"下一步\"]')",
        theme,
        query,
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
          borderRadius: getComputedStyle(e).borderRadius,
          background: getComputedStyle(e).backgroundColor,
          color: getComputedStyle(e).color,
          disabled: e.disabled,
        });
        const gaps = (list) =>
          list
            .slice(1)
            .map((b, i) =>
              Math.round(b.getBoundingClientRect().y) ===
              Math.round(list[i].getBoundingClientRect().y)
                ? Math.round(
                    b.getBoundingClientRect().x -
                      list[i].getBoundingClientRect().right,
                  )
                : `row +${Math.round(b.getBoundingClientRect().y - list[i].getBoundingClientRect().bottom)}`,
            );
        const row = document.querySelector('article[aria-label="执行 H-61"]');
        const form = row?.querySelector("form");
        const options = row
          ? [...row.querySelectorAll("form button[data-ui=button]")]
          : [];
        const label = form?.querySelector("label");
        const textarea = form?.querySelector("textarea");
        const submit = form?.querySelector("button[type=submit]");
        const openAction = row?.querySelector('button[aria-label="处理 H-61"]');
        const panel = document.querySelector('section[aria-label="下一步"]');
        const panelButtons = panel
          ? [
              ...panel.querySelectorAll(
                "[data-next-actions] [data-ui='button']",
              ),
            ]
          : [];
        const toolbar = document.querySelector(".cards-page-actions button");
        const alertIn = (el) =>
          el
            ? [...el.querySelectorAll("[role=alert], [role=status]")]
                .map((e) => e.textContent.trim())
                .filter(Boolean)
                .join(" | ")
            : null;
        return {
          viewport: { width: innerWidth, height: innerHeight },
          needsRow: row && {
            ...rect(row),
            open:
              row
                .querySelector("[data-needs-row-toggle]")
                ?.getAttribute("aria-expanded") === "true",
            openAction: openAction && button(openAction),
            form: form && rect(form),
            options: options.map(button),
            optionGaps: gaps(options),
            optionsToLabel:
              options.length && label
                ? Math.round(
                    label.getBoundingClientRect().y -
                      options[0].getBoundingClientRect().bottom,
                  )
                : null,
            optionsLeftVsLabel:
              options.length && label
                ? Math.round(
                    options[0].getBoundingClientRect().x -
                      label.getBoundingClientRect().x,
                  )
                : null,
            label: label && {
              ...rect(label),
              font: font(label),
              text: label.firstChild?.textContent?.trim(),
            },
            textarea: textarea && { ...rect(textarea), font: font(textarea) },
            submit: submit && {
              ...rect(submit),
              text: submit.textContent.trim(),
              disabled: submit.disabled,
            },
            feedback: alertIn(row),
          },
          rows: [...document.querySelectorAll("[data-needs-row]")].map((r) =>
            r.getAttribute("aria-label"),
          ),
          panel: panel && {
            ...rect(panel),
            title: panel.querySelector("h2")?.textContent ?? null,
            buttons: panelButtons.map(button),
            buttonGaps: gaps(panelButtons),
            feedback: alertIn(panel),
          },
          toolbarControl: toolbar && {
            ...rect(toolbar),
            font: font(toolbar),
          },
          overflow: {
            pageScrollWidth: document.documentElement.scrollWidth,
            page: document.documentElement.scrollWidth > innerWidth,
          },
        };
      });
    const record = async (name, scroll) => {
      const m = await measure();
      report.shots.push({ name, stage, ...m });
      if (m.overflow.page) problems.push(`${name}: page scrolls sideways`);
      await shot(name, scroll);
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
        await openNeeds(theme, "H-61");
        await record(`needs-${stage}-${tag}.png`);
        await openNeeds(theme, "H-62");
        await record(
          `plain-${stage}-${tag}.png`,
          'article[aria-label="执行 H-62"]',
        );
        await openCard(theme);
        await record(`card-${stage}-${tag}.png`);
        if (stage === "before") continue;
        // Pending: every result control waits for the one request.
        await openNeeds(theme, "H-61", "?answer=pending");
        await clickName("已执行 /clear H-61");
        await until(
          "document.querySelector('button[aria-label=\"已执行 /clear H-61\"]')?.disabled === true",
        );
        await record(`needs-pending-${tag}.png`);
        // Refused: the reason in the row, the action stays for a retry.
        await openNeeds(theme, "H-61", "?answer=fail");
        await clickName("已执行 /clear H-61");
        await until(
          "!!document.querySelector('article[aria-label=\"执行 H-61\"] [role=alert]')",
        );
        await record(`needs-failed-${tag}.png`);
        // Accepted: the list is read again; H-61 is gone.
        await openNeeds(theme, "H-61", "?answer=ok");
        await clickName("已执行 /clear H-61");
        await until(
          "!document.querySelector('article[aria-label=\"执行 H-61\"]')",
        );
        await record(`needs-done-${tag}.png`);
        await openCard(theme, "?answer=fail");
        await clickName("已执行 /clear H-61");
        await until(
          "!!document.querySelector('section[aria-label=\"下一步\"] [role=alert]')",
        );
        await record(`card-failed-${tag}.png`);
        await openCard(theme, "?answer=ok");
        await clickName("已执行 /clear H-61");
        await until(
          "!document.querySelector('button[aria-label=\"已执行 /clear H-61\"]')",
        );
        await record(`card-done-${tag}.png`);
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
      for (const page of ["needs", "plain", "card", "list"])
        pairs.push([
          `${page}-${t}`,
          `${page}-before-${t}.png`,
          `${page}-after-${t}.png`,
        ]);
      pairs.push([
        `list-needs-${t}`,
        `list-after-${t}.png`,
        `needs-after-${t}.png`,
      ]);
      pairs.push([
        `list-card-${t}`,
        `list-after-${t}.png`,
        `card-after-${t}.png`,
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
  resolve(output, "c891-measurements.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log("Wrote c891-measurements.json");
assert.deepEqual(problems, [], "layout problems");
