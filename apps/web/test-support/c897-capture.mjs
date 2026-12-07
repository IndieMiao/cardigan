// C-897: the shell's run-mode switch on synthetic data (c897-fixture.tsx: the
// page-skeleton's 7 cards and a run mode the page answers itself; no server
// or database). Fixed clock 2026-01-01T00:00Z, time zone Asia/Shanghai.
//
// Page-skeleton browser flags, 1440×1000 and 390×1000 × light/dark:
// - cards-before-* (baseline commit's src/, C897_BASELINE_REF): the cards
//   list without the switch;
// - cards-normal-*, cards-slow-* (restore 01-02 09:00), cards-rest-*
//   (restore 11:00 today): the cards list with the switch;
// - dialog-normal-*, dialog-slow-* (opened from slow), dialog-error-* (slow,
//   interval 10 → the server's refusal in the dialog);
// - compare-cards-*: before | rest at the same width and theme.
// Also checks: keyboard open (Enter) and Escape close without a write, focus
// back on the trigger; a refused switch keeps the shown mode; a confirmed
// switch shows the server's answer.
// c897-measurements.json: trigger, toolbar, dialog and control boxes and
// type, alignments and page scroll width.
//
// CHROMIUM_PATH=<chrome> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf \
//   node apps/web/test-support/c897-capture.mjs <new dir>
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
  process.env.C897_BASELINE_REF ?? "b8ad2cc375ea67357dbd6c9fb420e0bb595b3252";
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
  data: "synthetic: 7 cards (one per status), 1 capacity record each for Agent and CI; run mode answered in the page (normal / slow 120 min until 01-02 09:00 / rest until 11:00); fixed clock 2026-01-01T00:00Z",
  viewport: "1440×1000 / 390×1000, DPR 1, time zone Asia/Shanghai",
  scenes: {},
  checks: {},
};
const shots = {};
const problems = [];
const TRIGGER = 'button[aria-label^="运行模式"]';

for (const stage of ["before", "after"]) {
  const server = await createServer({
    root,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    css: { devSourcemap: false },
    plugins: [
      {
        name: "c897-fixture",
        enforce: "pre",
        load(id) {
          if (stage !== "before") return;
          const file = id.split("?")[0];
          if (!file.startsWith(`${src}/`)) return;
          return fromBaseline(file.slice(root.length));
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/__c897")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await server.transformIndexHtml(
                "/__c897",
                `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c897-fixture.tsx"></script></body></html>`,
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
    const base = server.resolvedUrls.local[0];
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setTimezoneOverride", {
      timezoneId: "Asia/Shanghai",
    });
    const run = (fn, ...a) =>
      evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
    const until = async (expression) => {
      const end = Date.now() + 20000;
      while (!(await evaluate(expression))) {
        assert(Date.now() < end, expression);
        await delay(50);
      }
    };
    const frames = () =>
      run(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
    const press = async (key, code, windowsVirtualKeyCode) => {
      for (const type of ["keyDown", "keyUp"])
        await send("Input.dispatchKeyEvent", {
          type,
          key,
          code,
          windowsVirtualKeyCode,
          // Enter activates a native button only with its text.
          ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
        });
    };
    const shot = async (name) => {
      await frames();
      await delay(200);
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      await writeFile(resolve(output, name), Buffer.from(data, "base64"));
      shots[name] = data;
      console.log(`Captured ${name}`);
    };
    const open = async (query, theme) => {
      await send("Page.navigate", { url: "about:blank" });
      await until("location.href === 'about:blank'");
      await send("Page.navigate", {
        url: `${base}__c897${query}#/p/p-1/cards?view=list`,
      });
      await until("!!document.querySelector('#root')");
      await run(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await send("Page.reload", {});
      await until(
        stage === "before"
          ? "!!document.querySelector('.capacity-wide') && !!document.querySelector('.card-table')"
          : `!!document.querySelector('.card-table') && !!document.querySelector('${TRIGGER}')`,
      );
      await evaluate("document.fonts.ready.then(() => true)");
      await run((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
      await run(() => document.activeElement?.blur());
    };
    const measureShell = () =>
      run((selector) => {
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x * 100) / 100,
            y: Math.round(r.y * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
            right: Math.round(r.right * 100) / 100,
          };
        };
        const type = (el) => {
          if (!el) return null;
          const s = getComputedStyle(el);
          return {
            fontSize: s.fontSize,
            lineHeight: s.lineHeight,
            fontWeight: s.fontWeight,
            paddingLeft: s.paddingLeft,
            paddingRight: s.paddingRight,
            columnGap: s.columnGap,
            borderRadius: s.borderRadius,
          };
        };
        const trigger = [...document.querySelectorAll(selector)].find(
          (el) => el.getClientRects().length > 0,
        );
        const icon = trigger?.querySelector("svg");
        const label = trigger?.querySelector(".ui-button-label");
        const sidebar = document.querySelector(".app > .sidebar");
        const header = document.querySelector(".mobile-header");
        const visible = (el) => !!el && el.getClientRects().length > 0;
        return {
          trigger: box(trigger),
          triggerType: type(trigger),
          triggerText: trigger?.textContent ?? null,
          triggerName: trigger?.getAttribute("aria-label") ?? null,
          icon: box(icon),
          label: box(label),
          iconToLabel:
            icon && label
              ? Math.round(
                  (label.getBoundingClientRect().x -
                    icon.getBoundingClientRect().right) *
                    100,
                ) / 100
              : null,
          brandRow: box(document.querySelector(".sidebar .brand-row")),
          projectSwitcher: box(
            document.querySelector(".sidebar .project-switcher"),
          ),
          sidebar: visible(sidebar) ? box(sidebar) : null,
          header: visible(header) ? box(header) : null,
          brand: visible(header) ? box(header.querySelector(".brand")) : null,
          needs: box(document.querySelector(".mobile-header .mobile-needs")),
          pageTitle: box(document.querySelector(".page-title h1, h1")),
          toolbarControl: box(
            document.querySelector(".ui-workspace [data-ui=button]"),
          ),
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        };
      }, TRIGGER);
    const measureDialog = () =>
      run(() => {
        const d = document.querySelector("[role=dialog]");
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x),
            y: Math.round(r.y),
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
          };
        };
        const all = (sel) => [...d.querySelectorAll(sel)].map(box);
        const s = (el) =>
          el
            ? `${getComputedStyle(el).fontSize}/${getComputedStyle(el).lineHeight}`
            : null;
        return {
          dialog: box(d),
          title: d.querySelector("h2")?.textContent ?? null,
          titleType: s(d.querySelector("h2")),
          legendType: s(d.querySelector("legend")),
          toggleGroup: box(d.querySelector("[data-ui=toggle-group]")),
          toggleItems: all("[data-ui=toggle-item]"),
          pressed: [...d.querySelectorAll("[aria-pressed=true]")].map(
            (e) => e.textContent,
          ),
          inputs: all("input"),
          labels: [...d.querySelectorAll("label")].map((l) =>
            l.childNodes[0]?.textContent?.trim(),
          ),
          footerButtons: all(".ui-dialog-footer button"),
          footerText: [...d.querySelectorAll(".ui-dialog-footer button")].map(
            (b) => b.textContent,
          ),
          alert: d.querySelector("[role=alert]")?.textContent ?? null,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
    const openDialog = async () => {
      await run((selector) => {
        [...document.querySelectorAll(selector)]
          .find((el) => el.getClientRects().length > 0)
          .focus();
      }, TRIGGER);
      await press("Enter", "Enter", 13);
      await until("!!document.querySelector('[role=dialog] form')");
      await frames();
    };
    const clickIn = (text) =>
      run((t) => {
        const b = [...document.querySelectorAll("[role=dialog] button")].find(
          (el) => el.textContent?.trim() === t,
        );
        b.click();
      }, text);
    const setInput = (label, value) =>
      run(
        (l, v) => {
          const input = [...document.querySelectorAll("[role=dialog] label")]
            .find((el) => el.textContent?.startsWith(l))
            ?.querySelector("input");
          const setter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          ).set;
          setter.call(input, v);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        },
        label,
        value,
      );
    const triggerText = () =>
      run(
        (selector) =>
          [...document.querySelectorAll(selector)].find(
            (el) => el.getClientRects().length > 0,
          )?.textContent,
        TRIGGER,
      );

    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const suffix = `${width}-${theme}`;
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
        if (stage === "before") {
          await open("?mode=rest&until=180", theme);
          report.scenes[`cards-before-${suffix}`] = await measureShell();
          await shot(`cards-before-${suffix}.png`);
          continue;
        }
        for (const [mode, query] of [
          ["normal", "?mode=normal"],
          ["slow", "?mode=slow&until=1500"],
          ["rest", "?mode=rest&until=180"],
        ]) {
          await open(query, theme);
          const m = await measureShell();
          report.scenes[`cards-${mode}-${suffix}`] = m;
          if (m.scrollWidth !== m.clientWidth)
            problems.push(`cards-${mode}-${suffix}: horizontal overflow`);
          if (m.trigger?.height !== 28)
            problems.push(`cards-${mode}-${suffix}: trigger not 28px`);
          await shot(`cards-${mode}-${suffix}.png`);
        }
        // Dialog opened from normal.
        await open("?mode=normal", theme);
        await openDialog();
        report.scenes[`dialog-normal-${suffix}`] = await measureDialog();
        await shot(`dialog-normal-${suffix}.png`);
        // Escape closes without writing; focus returns to the trigger.
        await clickIn("休息");
        await press("Escape", "Escape", 27);
        await until("!document.querySelector('[role=dialog]')");
        await frames();
        const escaped = await run(
          (selector) => ({
            focusOnTrigger: document.activeElement?.matches(selector) ?? false,
          }),
          TRIGGER,
        );
        escaped.text = await triggerText();
        report.checks[`escape-${suffix}`] = escaped;
        if (!escaped.focusOnTrigger || escaped.text !== "正常")
          problems.push(`escape-${suffix}: ${JSON.stringify(escaped)}`);
        // Dialog opened from slow, then a refused interval.
        await open("?mode=slow&until=1500", theme);
        await openDialog();
        report.scenes[`dialog-slow-${suffix}`] = await measureDialog();
        await shot(`dialog-slow-${suffix}.png`);
        await setInput("巡检间隔", "10");
        await clickIn("确定");
        await until("!!document.querySelector('[role=dialog] [role=alert]')");
        await run(() => document.activeElement?.blur());
        report.scenes[`dialog-error-${suffix}`] = await measureDialog();
        await shot(`dialog-error-${suffix}.png`);
        const refused = { text: await triggerText() };
        report.checks[`refused-${suffix}`] = refused;
        if (!refused.text?.startsWith("调慢"))
          problems.push(`refused-${suffix}: ${refused.text}`);
        // A valid answer is shown as the server returns it.
        await setInput("巡检间隔", "90");
        await clickIn("休息");
        await setInput("恢复时间", "");
        await clickIn("确定");
        await until("!document.querySelector('[role=dialog]')");
        const saved = { text: await triggerText() };
        report.checks[`saved-${suffix}`] = saved;
        if (saved.text !== "休息")
          problems.push(`saved-${suffix}: ${saved.text}`);
      }
  } finally {
    await browser?.close();
    await server.close();
  }
}

// Side by side, same width and theme: the cards page before | with the switch.
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
});
const browser = await chromium({ args: ["--force-color-profile=srgb"] });
try {
  await server.listen();
  await browser.send("Page.navigate", { url: server.resolvedUrls.local[0] });
  await delay(500);
  const call = (fn, ...a) =>
    browser.evaluate(`(${fn.toString()})(...${JSON.stringify(a)})`);
  report.diffs = {};
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}`;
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
          let minX = Infinity,
            minY = Infinity,
            maxX = -1,
            maxY = -1;
          for (let i = 0; i < x.length; i += 4)
            if (
              x[i] !== y[i] ||
              x[i + 1] !== y[i + 1] ||
              x[i + 2] !== y[i + 2] ||
              x[i + 3] !== y[i + 3]
            ) {
              diff++;
              const p = i / 4,
                px = p % pa.width,
                py = Math.floor(p / pa.width);
              minX = Math.min(minX, px);
              maxX = Math.max(maxX, px);
              minY = Math.min(minY, py);
              maxY = Math.max(maxY, py);
            }
          const canvas = document.createElement("canvas");
          canvas.width = pa.width * 2 + 16;
          canvas.height = Math.max(pa.height, pb.height);
          const context = canvas.getContext("2d");
          context.fillStyle = "#808080";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(pa, 0, 0);
          context.drawImage(pb, pa.width + 16, 0);
          return {
            diff,
            bounds: diff ? { minX, minY, maxX, maxY } : null,
            image: canvas.toDataURL("image/png").slice(22),
          };
        },
        shots[`cards-before-${suffix}.png`],
        shots[`cards-rest-${suffix}.png`],
      );
      report.diffs[`cards-${suffix}`] = {
        pixels: out.diff,
        bounds: out.bounds,
      };
      await writeFile(
        resolve(output, `compare-cards-${suffix}.png`),
        Buffer.from(out.image, "base64"),
      );
      console.log(`Captured compare-cards-${suffix}.png (diff ${out.diff})`);
    }
} finally {
  await browser.close();
  await server.close();
}
report.problems = problems;
await writeFile(
  resolve(output, "c897-measurements.json"),
  JSON.stringify(report, null, 2),
);
console.log("Wrote c897-measurements.json");
assert.deepEqual(problems, [], "layout problems");
