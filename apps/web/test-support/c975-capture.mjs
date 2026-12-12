// C-975 evidence: the timeline's type icon copies the entry's full number.
// Synthetic fixture only (c975-fixture.tsx); no backend, database or
// production records.
// Usage: CHROMIUM_PATH=... node test-support/c975-capture.mjs <output-dir> [before|after] [before-dir]
// For `before`, first check out the baseline's apps/web/src
// (`git checkout <base> -- apps/web/src`; CSS imports are read from disk),
// then restore it with `git checkout HEAD -- apps/web/src`.
// With a before-dir (the `before` run's output) it also writes before|after
// side-by-side images and per-image pixel differences. Every run writes the
// timeline beside the card list (the reference page) at the same width and
// theme. The `after` run also hovers an icon, copies with the mouse and with
// the keyboard (Tab focus, Enter) and reads the real clipboard.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c975-evidence");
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
      name: "c975-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c975")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c975",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c975-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
const results = [];
const copies = [];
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
  await send("Browser.grantPermissions", {
    origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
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
  const open = async (width, theme, hash) => {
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
    await send("Page.navigate", { url: `${origin}/__c975${hash}` });
    await until(
      "document.readyState === 'complete' && !!document.querySelector('#root > *')",
    );
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
  };
  const openTimeline = async (width, theme, project, card) => {
    await open(width, theme, `#/p/${project}/cards/${card}`);
    await until("!!document.querySelector('[role=tab]')");
    await run(() =>
      [...document.querySelectorAll("[role=tab]")]
        .find((t) => t.textContent?.startsWith("时间线"))
        ?.click(),
    );
    await until("document.querySelectorAll('.timeline-icon').length >= 3");
    await settle();
    await delay(200);
  };
  const measure = () =>
    run(() => {
      const px = (v) => Math.round(Number.parseFloat(v) * 100) / 100;
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) };
      };
      const tooltip = document.querySelector("[role=tooltip]");
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        focused: document.activeElement?.getAttribute("aria-label") ?? null,
        tooltip: tooltip?.textContent ?? null,
        feedback: [...document.querySelectorAll(".request-feedback")]
          .map((e) => e.textContent)
          .filter(Boolean),
        pastedLinks: [...document.querySelectorAll(".timeline-body a")].map(
          (a) => ({ text: a.textContent, href: a.getAttribute("href") }),
        ),
        icons: [...document.querySelectorAll(".timeline-icon")].map((icon) => {
          const s = getComputedStyle(icon);
          const svg = icon.querySelector("svg");
          const row = icon.parentElement;
          return {
            tag: icon.tagName.toLowerCase(),
            label: icon.getAttribute("aria-label"),
            hidden: icon.closest("[aria-hidden=true]") !== null,
            tabIndex: icon.tabIndex,
            dataIcon: icon.dataset.icon,
            box: box(icon),
            svg: box(svg),
            offsetFromEntry: row
              ? {
                  left: px(
                    icon.getBoundingClientRect().left -
                      row.getBoundingClientRect().left,
                  ),
                  top: px(
                    icon.getBoundingClientRect().top -
                      row.getBoundingClientRect().top,
                  ),
                }
              : null,
            style: {
              border: `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`,
              radius: s.borderTopLeftRadius,
              background: s.backgroundColor,
              color: s.color,
              cursor: s.cursor,
              padding: s.padding,
              outline: `${s.outlineWidth} ${s.outlineStyle} ${s.outlineColor}`,
              outlineOffset: s.outlineOffset,
              transform: s.transform,
            },
          };
        }),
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
  const record = async (name, metrics) => {
    const m = metrics ?? (await measure());
    assert(!m.overflow, `${name}: page overflows`);
    await shot(name);
    results.push({ name, ...m });
    console.log(`Captured ${name}`);
    return m;
  };
  const center = (selector) =>
    run((selector) => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, selector);
  const mouse = async (type, { x, y }) =>
    send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  const key = async (code, keyName, windowsKeyCode, text) => {
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      code,
      key: keyName,
      windowsVirtualKeyCode: windowsKeyCode,
    });
    if (text)
      await send("Input.dispatchKeyEvent", {
        type: "char",
        text,
        key: keyName,
      });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      code,
      key: keyName,
      windowsVirtualKeyCode: windowsKeyCode,
    });
  };
  const clipboard = () => run(() => navigator.clipboard.readText());
  const resetClipboard = () =>
    run(() => navigator.clipboard.writeText("(empty)"));

  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      // The reference page at the same width and theme.
      await open(width, theme, "#/p/cardigan/cards?view=list");
      await until("!!document.querySelector('.card-table')");
      await settle();
      await delay(200);
      await record(`list-${suffix}`);
      for (const [project, card, own] of [
        ["cardigan", "C-970", 3],
        ["sensen", "C-697", 76],
      ]) {
        await openTimeline(width, theme, project, card);
        await record(`timeline-${project}-${suffix}`);
        if (phase === "before") continue;
        const comment = `[id="entry-${card}#${own}"] > .timeline-icon`;
        const event = ".system-group > .timeline-icon";
        // Hover: pointer cursor, hover look and the hint naming the number.
        await mouse("mouseMoved", await center(comment));
        await until("!!document.querySelector('[role=tooltip]')", 5000);
        await delay(300);
        await record(`hover-${project}-${suffix}`);
        // Mouse: comment, then the system event.
        for (const [kind, selector] of [
          ["comment", comment],
          ["system", event],
        ]) {
          await resetClipboard();
          const at = await center(selector);
          await mouse("mouseMoved", at);
          await mouse("mousePressed", at);
          await mouse("mouseReleased", at);
          await until(
            "[...document.querySelectorAll('.request-feedback')].some((e) => e.textContent === '已复制')",
            5000,
          );
          const label = await run(
            (s) => document.querySelector(s).getAttribute("aria-label"),
            selector,
          );
          copies.push({
            width,
            theme,
            project,
            kind,
            via: "mouse",
            label,
            clipboard: await clipboard(),
          });
          if (kind === "comment") await record(`copied-${project}-${suffix}`);
        }
        // Keyboard: Tab onto the comment icon, Enter copies.
        await openTimeline(width, theme, project, card);
        await resetClipboard();
        await run((s) => {
          const icon = document.querySelector(s);
          const all = [
            ...document.querySelectorAll(
              "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])",
            ),
          ];
          all[all.indexOf(icon) - 1]?.focus();
        }, comment);
        await key("Tab", "Tab", 9);
        await until(
          `document.activeElement === document.querySelector(${JSON.stringify(comment)})`,
          5000,
        );
        await key("Enter", "Enter", 13, "\r");
        await until(
          "[...document.querySelectorAll('.request-feedback')].some((e) => e.textContent === '已复制')",
          5000,
        );
        await delay(300);
        const focused = await record(`keyboard-${project}-${suffix}`);
        copies.push({
          width,
          theme,
          project,
          kind: "comment",
          via: "keyboard (Tab, Enter)",
          label: focused.focused,
          clipboard: await clipboard(),
        });
        await mouse("mouseMoved", { x: 0, y: 0 });
      }
    }
  assert.deepEqual(browser.errors, []);
  if (phase === "after")
    for (const c of copies)
      assert.equal(c.label, `复制引用 ${c.clipboard}`, JSON.stringify(c));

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
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      for (const page of [
        "timeline-cardigan",
        ...(phase === "after" ? ["hover-cardigan", "keyboard-sensen"] : []),
      ])
        await writeFile(
          resolve(output, `reference-${page}-${suffix}`),
          Buffer.from(
            await pair(shots[`list-${suffix}`], shots[`${page}-${suffix}`]),
            "base64",
          ),
        );
    }
  const diffs = {};
  if (before) {
    for (const name of Object.keys(shots)) {
      if (!/^(?:list|timeline)-/.test(name)) continue;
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
      if (!name.startsWith("list-"))
        await writeFile(
          resolve(output, `side-by-side-${name}`),
          Buffer.from(await pair(old, shots[name]), "base64"),
        );
    }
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
        data: "c975-fixture.tsx: 2 projects (CDG, SEN), 1 card each with 3 timeline entries (an Agent comment, a single system event, a member comment pasting the other project's full timeline number); fixed clock 2026-01-01 00:00 UTC",
        copies,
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
