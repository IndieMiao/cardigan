// C-989 evidence: the 成员 settings panel (members table, member drawer,
// invitation form and link, a failed grant, the deactivation question) and a
// member refused the page. Synthetic fixture only (c989-fixture.tsx); no
// backend, database or production records.
// Usage: CHROMIUM_PATH=... node test-support/c989-capture.mjs <output-dir> [before|after] [before-dir]
// For `before`, first check out the baseline's apps/web/src
// (`git checkout <base> -- apps/web/src`; CSS imports are read from disk),
// then restore it with `git checkout HEAD -- apps/web/src`.
// Every run captures the cards list (the reference page) and the settings
// page (偏好) at 1440/390 × light/dark. The `after` run adds the members
// scenes and the clicks: role change → one write and the row follows; a
// grant that fails → the reason on that project's row, value unchanged;
// 停用 → question → row 已停用 → 恢复.
// With a before-dir it writes before|after side-by-side images and pixel
// differences, and the members page beside the card list at the same width
// and theme.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c989-evidence");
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
      name: "c989-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c989")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c989",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c989-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
const results = [];
const checks = [];
const shots = {};
let browser;
try {
  await mkdir(output, { recursive: true });
  await server.listen();
  const origin = new URL(server.resolvedUrls.local[0]).origin;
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
  const open = async (width, theme, path) => {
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
    await send("Page.navigate", { url: `${origin}/__c989${path}` });
    await until(
      "document.readyState === 'complete' && !!document.querySelector('#root > *')",
    );
    await run((theme) => {
      localStorage.clear();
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
      const text = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e);
        return {
          font: `${s.fontSize}/${s.lineHeight}`,
          weight: s.fontWeight,
          color: s.color,
        };
      };
      const title = document.querySelector("h1");
      const nav = [
        ...document.querySelectorAll('nav[aria-label="设置分栏"] button'),
      ];
      const panel = document.querySelector(
        "section[data-settings-content]:not([hidden])",
      );
      const table = document.querySelector('table[aria-label="成员列表"]');
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
      const controls = dialog
        ? [...dialog.querySelectorAll("button, [role=combobox], input")]
        : [];
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        pageTitle: {
          box: box(title),
          ...text(title),
          text: title?.textContent,
        },
        nav: nav.map((b) => ({
          text: b.textContent,
          box: box(b),
          current: b.getAttribute("aria-current"),
          ...text(b),
        })),
        panel: panel
          ? {
              box: box(panel),
              title: {
                box: box(panel.querySelector("h2")),
                ...text(panel.querySelector("h2")),
              },
              action: box(panel.querySelector("h2 ~ div button")),
            }
          : null,
        table: table
          ? {
              box: box(table),
              head: box(table.querySelector("thead tr")),
              headCell: text(table.querySelector("th")),
              rows: [...table.querySelectorAll("tbody tr")].map((r) => ({
                box: box(r),
                text: r.textContent,
              })),
              cell: text(table.querySelector("tbody td")),
              nameButton: text(table.querySelector("tbody td button")),
            }
          : null,
        dialog: dialog
          ? {
              box: box(dialog),
              title: {
                ...text(dialog.querySelector("h2")),
                text: dialog.querySelector("h2")?.textContent,
              },
              controls: controls.map((c) => ({
                name:
                  c.getAttribute("aria-label") ??
                  c.textContent?.trim().slice(0, 24),
                box: box(c),
              })),
              rowWarnings: [...dialog.querySelectorAll("[data-settings-row]")]
                .filter((r) => r.querySelector("svg.lucide-triangle-alert, p"))
                .map((r) => r.textContent),
            }
          : null,
        alerts: [...document.querySelectorAll('[role="alert"]')].map(
          (e) => e.textContent,
        ),
        empty:
          document.querySelector("p.empty, .ui-empty")?.textContent ?? null,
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
    const m = await measure();
    assert(!m.overflow, `${name}: page overflows`);
    await shot(name);
    results.push({ name, ...m });
    console.log(`Captured ${name}`);
    return m;
  };
  const center = (selector) =>
    run((selector) => {
      const e = document.querySelector(selector);
      e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, selector);
  const click = async (selector) => {
    const at = await center(selector);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        x: at.x,
        y: at.y,
        button: type === "mouseMoved" ? "none" : "left",
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
  };
  /** Mark the element `find` returns so it can be clicked by selector. */
  const mark = (name, find) =>
    run(
      (name, find) => {
        for (const e of document.querySelectorAll(`[data-c989="${name}"]`))
          e.removeAttribute("data-c989");
        new Function(`return (${find})`)()()?.setAttribute("data-c989", name);
      },
      name,
      find.toString(),
    );
  const button = (label) =>
    mark(
      "button",
      `() => [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === ${JSON.stringify(label)}).at(-1)`,
    ).then(() => '[data-c989="button"]');
  const combobox = (label) =>
    mark(
      "combobox",
      `() => [...document.querySelectorAll('[role="dialog"] [role="combobox"]')].find((c) => document.getElementById(c.getAttribute("aria-labelledby"))?.textContent === ${JSON.stringify(label)})`,
    ).then(() => '[data-c989="combobox"]');
  const choose = async (label, value) => {
    await click(await combobox(label));
    await until("!!document.querySelector('[role=option]')");
    await click(`[role=option][data-value="${value}"]`);
    await until("!document.querySelector('[role=listbox]')");
  };
  const writes = () => run(() => window.__c989.writes.length);
  const ready = async (expression) => {
    await until(expression);
    await settle();
    await delay(200);
  };
  const members = "#/p/p-1/settings?tab=members";
  const tableReady =
    "!!document.querySelector('table[aria-label=成员列表] tbody tr')";
  const openMember = async (name) => {
    await click(await button(name));
    await until(
      `[...document.querySelectorAll('[role=dialog] h2')].some((h) => h.textContent === ${JSON.stringify(name)})`,
    );
  };
  const rowText = (name) =>
    run(
      (name) =>
        [
          ...document.querySelectorAll("table[aria-label=成员列表] tbody tr"),
        ].find((r) => r.querySelector("button")?.textContent === name)
          ?.textContent ?? null,
      name,
    );

  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      await open(width, theme, "#/p/p-1/cards?view=list");
      await ready("!!document.querySelector('.card-table tbody tr')");
      await record(`list-${suffix}`);
      await open(width, theme, "#/p/p-1/settings");
      await ready(
        "!!document.querySelector('nav[aria-label=设置分栏] button')",
      );
      await record(`settings-${suffix}`);
      if (phase === "before") continue;
      await open(width, theme, members);
      await ready(tableReady);
      await record(`members-${suffix}`);
      await openMember("李四");
      await ready("!!document.querySelector('[role=dialog] [role=combobox]')");
      await record(`member-drawer-${suffix}`);
      await click(await button("停用"));
      await ready(
        "!!document.querySelector('[role=alertdialog], [role=dialog] [role=dialog]') || [...document.querySelectorAll('[role=dialog] h2')].some((h) => h.textContent === '停用 李四？')",
      );
      await record(`confirm-${suffix}`);
      await open(width, theme, members);
      await ready(tableReady);
      await openMember("王五");
      await ready("!!document.querySelector('[role=dialog] [role=combobox]')");
      await choose("合成项目二", "observer");
      await until(
        "[...document.querySelectorAll('[role=dialog] [data-settings-row]')].some((r) => r.textContent.includes('合成失败'))",
      );
      await settle();
      await delay(200);
      const failed = await record(`failed-${suffix}`);
      checks.push({
        width,
        theme,
        case: "failed grant",
        rowWarnings: failed.dialog?.rowWarnings,
        selectAfter: await run(
          () =>
            [
              ...document.querySelectorAll('[role="dialog"] [role="combobox"]'),
            ].find(
              (c) =>
                document.getElementById(c.getAttribute("aria-labelledby"))
                  ?.textContent === "合成项目二",
            )?.textContent,
        ),
        row: await rowText("王五"),
      });
      await open(width, theme, members);
      await ready(tableReady);
      await click(await button("邀请成员"));
      await ready("!!document.querySelector('[role=dialog] form')");
      await record(`invite-${suffix}`);
      await choose("Cardigan 自己", "member");
      await click(await button("生成邀请链接"));
      await ready("!!document.querySelector('[role=dialog] input[readonly]')");
      await record(`invite-link-${suffix}`);
      await open(width, theme, `?member${members}`);
      await ready(
        "[...document.querySelectorAll('p, div')].some((e) => e.textContent === '仅管理员可以访问')",
      );
      const refused = await record(`refused-${suffix}`);
      checks.push({
        width,
        theme,
        case: "member opens the members page directly",
        table: refused.table,
        settingsNav: await run(() =>
          [...document.querySelectorAll("a")].some(
            (a) => a.textContent?.trim() === "设置",
          ),
        ),
      });
    }

  if (phase === "after") {
    // Role change, deactivate and restore: one write each, the row follows.
    await open(1440, "light", members);
    await ready(tableReady);
    const flow = [
      { step: "start", row: await rowText("李四"), writes: await writes() },
    ];
    await openMember("李四");
    await ready("!!document.querySelector('[role=dialog] [role=combobox]')");
    await choose("全局角色", "observer");
    await until(
      "!document.querySelector('[role=dialog] [role=combobox][disabled]')",
    );
    await delay(300);
    flow.push({
      step: "role → 观察者",
      row: await rowText("李四"),
      writes: await writes(),
    });
    await click(await button("停用"));
    await until(
      "[...document.querySelectorAll('[role=dialog] h2')].some((h) => h.textContent === '停用 李四？')",
    );
    await click(await button("停用"));
    await until(
      "[...document.querySelectorAll('button')].some((b) => b.textContent === '恢复')",
    );
    await delay(300);
    flow.push({
      step: "停用 confirmed",
      row: await rowText("李四"),
      writes: await writes(),
    });
    await record("member-deactivated-1440-light.png");
    await click(await button("恢复"));
    await until(
      "[...document.querySelectorAll('button')].some((b) => b.textContent === '停用')",
    );
    await delay(300);
    flow.push({
      step: "恢复",
      row: await rowText("李四"),
      writes: await writes(),
    });
    checks.push({ case: "role, deactivate, restore", flow });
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
  if (phase === "after")
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        const suffix = `${width}-${theme}.png`;
        for (const page of ["members", "member-drawer"])
          await writeFile(
            resolve(output, `reference-${page}-${suffix}`),
            Buffer.from(
              await pair(shots[`list-${suffix}`], shots[`${page}-${suffix}`]),
              "base64",
            ),
          );
      }
  const diffs = {};
  if (before)
    for (const name of Object.keys(shots)) {
      if (!/^(?:list|settings)-\d+-(?:light|dark)\.png$/.test(name)) continue;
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
      await writeFile(
        resolve(output, `side-by-side-${name}`),
        Buffer.from(await pair(old, shots[name]), "base64"),
      );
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
        data: "c989-fixture.tsx: 2 synthetic projects, the page-skeleton fixture's 7 synthetic cards, 4 synthetic members (administrator; member with 2 grants; observer with 1 grant; deactivated member, never signed in); saving a grant for 王五 fails; `?member` signs in as a member; fixed clock 2026-01-01 00:00 UTC; in-memory, no backend",
        checks,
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
