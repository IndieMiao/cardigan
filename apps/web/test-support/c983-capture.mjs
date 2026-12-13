// C-983 evidence: favorite stars on the board and the card detail, and the
// 收藏 page. Synthetic fixture only (c983-fixture.tsx); no backend, database
// or production records.
// Usage: CHROMIUM_PATH=... node test-support/c983-capture.mjs <output-dir> [before|after] [before-dir]
// For `before`, first check out the baseline's apps/web/src
// (`git checkout <base> -- apps/web/src`; CSS imports are read from disk),
// then restore it with `git checkout HEAD -- apps/web/src`.
// Every run captures the cards page (board and list, the reference page),
// the card detail and the board with the card drawer at 1440/390 × light/dark.
// The `after` run adds the 收藏 page (filled and empty), a failed save, and
// clicks: board star → drawer agrees → one request per click → 收藏 lists it.
// With a before-dir it writes before|after side-by-side images and pixel
// differences, and the 收藏 page beside the card list at the same width and theme.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c983-evidence");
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
      name: "c983-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c983")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c983",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c983-fixture.tsx"></script></body></html>`,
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
    await send("Page.navigate", { url: `${origin}/__c983${path}` });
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
      const starOf = (b) => {
        const s = getComputedStyle(b);
        const svg = b.querySelector("svg");
        return {
          label: b.getAttribute("aria-label"),
          pressed: b.getAttribute("aria-pressed"),
          disabled: b.getAttribute("aria-disabled"),
          box: box(b),
          svg: box(svg),
          color: s.color,
          fill: svg?.getAttribute("fill"),
          radius: s.borderTopLeftRadius,
        };
      };
      const stars = [
        ...document.querySelectorAll('button[aria-label^="收藏 "]'),
      ];
      const boardCard = document.querySelector(".board-card");
      const head = boardCard?.querySelector(".card-tile-head");
      const id = head?.querySelector(".card-id");
      const headStar = head?.querySelector('button[aria-label^="收藏 "]');
      const table = document.querySelector('[aria-label="收藏的卡片"] table');
      const title = document.querySelector(".ui-page-header h1, h1");
      const nav = [...document.querySelectorAll(".sidebar .nav-item")].find(
        (a) => a.textContent?.trim() === "收藏",
      );
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        pageTitle: { box: box(title), ...text(title) },
        stars: stars.map(starOf),
        boardHead: head
          ? {
              head: box(head),
              id: box(id),
              star: box(headStar),
              gapIdToStarButton:
                id && headStar
                  ? px(
                      headStar.getBoundingClientRect().left -
                        id.getBoundingClientRect().right,
                    )
                  : null,
            }
          : null,
        errors: [...document.querySelectorAll('[role="alert"]')].map((e) => ({
          text: e.textContent,
          box: box(e),
          ...text(e),
        })),
        navFavorites: nav
          ? {
              box: box(nav),
              current: nav.getAttribute("aria-current"),
              ...text(nav.querySelector("span")),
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
              titleLink: text(table.querySelector("tbody a.ui-data-title")),
            }
          : null,
        empty: document.querySelector("p.empty")?.textContent ?? null,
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
      const r = document.querySelector(selector).getBoundingClientRect();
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
  const pressed = (scope, cardId) =>
    run(
      (scope, cardId) =>
        document
          .querySelector(`${scope} button[aria-label="收藏 ${cardId}"]`)
          ?.getAttribute("aria-pressed") ?? null,
      scope,
      cardId,
    );
  const writes = () => run(() => window.__c983.writes.length);
  const ready = async (expression) => {
    await until(expression);
    await settle();
    await delay(200);
  };

  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      await open(width, theme, "#/p/p-1/cards?view=list");
      await ready("!!document.querySelector('.card-table tbody tr')");
      await record(`list-${suffix}`);
      await open(width, theme, "#/p/p-1/cards?view=board");
      await ready("document.querySelectorAll('.board-card').length >= 7");
      await record(`board-${suffix}`);
      await open(width, theme, "#/p/p-1/cards/C-2");
      await ready("!!document.querySelector('.card-header')");
      await record(`detail-${suffix}`);
      await open(width, theme, "#/p/p-1/cards?view=board&card=C-2");
      await ready("!!document.querySelector('[role=dialog] .card-header')");
      await record(`drawer-${suffix}`);
      if (phase === "before") continue;
      await open(width, theme, "#/p/p-1/favorites");
      await ready(
        "!!document.querySelector('[aria-label=收藏的卡片] tbody tr')",
      );
      await record(`favorites-${suffix}`);
      await open(width, theme, "?empty#/p/p-1/favorites");
      await ready("!!document.querySelector('p.empty')");
      await record(`favorites-empty-${suffix}`);
      // A failed save: the star returns to outline and 保存失败 shows beside it.
      await open(width, theme, "#/p/p-1/cards?view=board");
      await ready("document.querySelectorAll('.board-card').length >= 7");
      const failing =
        '.board-card[data-card-id="C-5"] button[aria-label="收藏 C-5"]';
      await run(
        (s) => document.querySelector(s).scrollIntoView({ block: "center" }),
        failing,
      );
      await click(failing);
      const pending = await pressed('.board-card[data-card-id="C-5"]', "C-5");
      await until(
        "!!document.querySelector('.board-card[data-card-id=\"C-5\"] [role=alert]')",
      );
      await run(() => document.activeElement?.blur());
      await delay(200);
      const failed = await record(`failed-${suffix}`);
      checks.push({
        width,
        theme,
        case: "failed save",
        pressedWhilePending: pending,
        pressedAfter: await pressed('.board-card[data-card-id="C-5"]', "C-5"),
        alert: failed.errors.map((e) => e.text),
      });
    }

  if (phase === "after") {
    // Board star → the drawer agrees → each click one request → 收藏 lists it.
    await open(1440, "light", "#/p/p-1/cards?view=board&card=C-3");
    await ready("!!document.querySelector('[role=dialog] .card-header')");
    const boardStar =
      '.board-card[data-card-id="C-3"] button[aria-label="收藏 C-3"]';
    const drawerStar = '[role=dialog] button[aria-label="收藏 C-3"]';
    const step = async (name) => ({
      step: name,
      board: await pressed('.board-card[data-card-id="C-3"]', "C-3"),
      drawer: await pressed("[role=dialog]", "C-3"),
      writes: await writes(),
    });
    const flow = [await step("start")];
    // The drawer is modal, so the board star is clicked by script here.
    await run((s) => document.querySelector(s).click(), boardStar);
    await run((s) => document.querySelector(s).click(), boardStar);
    flow.push(await step("board star clicked twice while saving"));
    await until(
      `!document.querySelector(${JSON.stringify(drawerStar)})?.hasAttribute("aria-disabled")`,
    );
    flow.push(await step("saved"));
    await click(drawerStar);
    await until(
      `document.querySelector(${JSON.stringify(drawerStar)})?.getAttribute("aria-pressed") === "false" && !document.querySelector(${JSON.stringify(drawerStar)})?.hasAttribute("aria-disabled")`,
    );
    flow.push(await step("drawer star clicked (unfavorite)"));
    await click(drawerStar);
    await until(
      `!document.querySelector(${JSON.stringify(drawerStar)})?.hasAttribute("aria-disabled")`,
    );
    flow.push(await step("drawer star clicked (favorite)"));
    await settle();
    await delay(200);
    await record("drawer-after-click-1440-light.png");
    // Same tab: Escape closes the drawer, the sidebar's 收藏 opens the page
    // with C-3 first (most recent).
    for (const type of ["rawKeyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", {
        type,
        code: "Escape",
        key: "Escape",
        windowsVirtualKeyCode: 27,
      });
    await until("!document.querySelector('[role=dialog]')");
    await run(() =>
      [...document.querySelectorAll(".sidebar .nav-item")]
        .find((a) => a.textContent?.trim() === "收藏")
        ?.setAttribute("data-c983", "nav"),
    );
    await click('.sidebar [data-c983="nav"]');
    await ready("!!document.querySelector('[aria-label=收藏的卡片] tbody tr')");
    const listed = await run(() =>
      [...document.querySelectorAll("[aria-label=收藏的卡片] tbody tr")].map(
        (r) => r.querySelector(".id-badge")?.textContent ?? r.textContent,
      ),
    );
    flow.push({ step: "收藏 page rows", rows: listed });
    // Unfavorite in a row: removed once stored, focus to the next row's star.
    await click('[aria-label=收藏的卡片] button[aria-label="收藏 C-3"]');
    await until(
      "!document.querySelector('[aria-label=收藏的卡片] button[aria-label=\"收藏 C-3\"]')",
    );
    await delay(100);
    flow.push({
      step: "row unfavorited",
      rows: await run(() =>
        [...document.querySelectorAll("[aria-label=收藏的卡片] tbody tr")].map(
          (r) => r.querySelector(".id-badge")?.textContent,
        ),
      ),
      focused: await run(
        () => document.activeElement?.getAttribute("aria-label") ?? null,
      ),
      writes: await writes(),
    });
    await record("favorites-after-remove-1440-light.png");
    checks.push({ case: "board ↔ drawer ↔ 收藏", flow });
    // Keyboard: Enter on a focused row star unfavorites it; focus moves on.
    await open(1440, "light", "#/p/p-1/favorites");
    await ready("!!document.querySelector('[aria-label=收藏的卡片] tbody tr')");
    await run(() =>
      document
        .querySelector('[aria-label=收藏的卡片] button[aria-label="收藏 C-7"]')
        .focus(),
    );
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      code: "Enter",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await send("Input.dispatchKeyEvent", {
      type: "char",
      text: "\r",
      key: "Enter",
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      code: "Enter",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await until(
      "!document.querySelector('[aria-label=收藏的卡片] button[aria-label=\"收藏 C-7\"]')",
    );
    await delay(300);
    checks.push({
      case: "keyboard: Enter on the focused C-7 star",
      rows: await run(() =>
        [...document.querySelectorAll("[aria-label=收藏的卡片] tbody tr")].map(
          (r) => r.querySelector(".id-badge")?.textContent,
        ),
      ),
      focused: await run(
        () => document.activeElement?.getAttribute("aria-label") ?? null,
      ),
      focusVisible: await run(() =>
        document.activeElement?.matches(":focus-visible"),
      ),
    });
    await record("favorites-keyboard-1440-light.png");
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
        for (const page of ["favorites", "favorites-empty", "board"])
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
      if (!/^(?:list|board|detail|drawer)-\d+-(?:light|dark)\.png$/.test(name))
        continue;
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
        data: "c983-fixture.tsx: 1 project, the page-skeleton fixture's 7 synthetic cards (one per status); C-2, C-4, C-7 favorited (C-7 newest); saving C-5 fails; fixed clock 2026-01-01 00:00 UTC; in-memory favorites, no backend",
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
