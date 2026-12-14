// C-1010 evidence: the cards page (board) before and after, with the bundled
// Noto Sans SC only and with an installed Chinese font, at 1440/390 in light
// and dark. Synthetic load fixture only (210 cards, 60 on the board); no
// dispatcher, no production data.
//
//   node apps/web/test-support/c1010-capture.mjs <output-dir> \
//     --build after=apps/web/dist --build before=<baseline dist> \
//     --fonts bundled=apps/web/test-support/page-skeleton-fonts.conf \
//     --fonts installed=<fontconfig with a Chinese font>
//
// Run from the repository root (see docs/plans/C-1010.md). Writes PNGs,
// before|after and bundled|installed side-by-side images and measurements.json.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadFixture } from "../../server/test-support/load-fixture.mjs";
import { chromium } from "./chromium.mjs";

const sharp = createRequire(
  new URL("../../server/package.json", import.meta.url),
)("sharp");
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    build: { type: "string", multiple: true },
    fonts: { type: "string", multiple: true },
  },
});
const pairs = (list) =>
  list.map((entry) => {
    const [label, path] = entry.split("=");
    return { label, path: resolve(path) };
  });
const builds = pairs(values.build ?? ["after=apps/web/dist"]);
const fontSets = pairs(
  values.fonts ?? ["bundled=apps/web/test-support/page-skeleton-fonts.conf"],
);
const output = resolve(positionals[0] ?? "c1010-evidence");
await mkdir(output, { recursive: true });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

const PAGE_SCRIPT = `
  window.c1010 = { shifts: [] };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      if (!entry.hadRecentInput) window.c1010.shifts.push(+entry.value.toFixed(5));
  }).observe({ type: "layout-shift", buffered: true });
`;
// Everything the checklist asks to compare, read from the live page.
const MEASURE = `(() => {
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      font: s.fontSize + "/" + s.lineHeight, weight: s.fontWeight }; };
  const cards = [...document.querySelectorAll(".board-card")];
  const titles = [...document.querySelectorAll(".board-card .card-title")];
  const board = document.querySelector('.board[aria-label="看板"]');
  return {
    pageTitle: box(document.querySelector(".cards-page h1, .cards-page .page-title")),
    createButton: box([...document.querySelectorAll("button")].find((b) => b.textContent === "新建需求")),
    search: box(document.querySelector('input[type="search"]')),
    columnTitle: box(document.querySelector(".board-column-title")),
    firstCard: box(cards[0]),
    firstCardTitle: box(titles[0]),
    cards: cards.length,
    cardHeights: cards.map((c) => +c.getBoundingClientRect().height.toFixed(1)),
    titleLines: titles.map((t) => Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight))),
    documentScroll: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
    boardScroll: board && { scrollWidth: board.scrollWidth, clientWidth: board.clientWidth },
    shifts: window.c1010.shifts,
    fontFaces: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family).filter((v, i, a) => a.indexOf(v) === i),
    fontFiles: performance.getEntriesByType("resource").filter((r) => r.name.endsWith(".woff2")).length,
  };
})()`;

const shots = {};
const results = {};
let version;
const servers = [];
try {
  for (const build of builds)
    servers.push({
      ...build,
      fixture: await loadFixture(undefined, { staticDir: build.path }),
    });
  for (const fonts of fontSets) {
    process.env.FONTCONFIG_FILE = fonts.path;
    const browser = await chromium();
    try {
      version ??= (await browser.send("Browser.getVersion")).product;
      await browser.send("Network.enable");
      await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: PAGE_SCRIPT,
      });
      for (const { label, fixture } of servers)
        for (const width of [1440, 390])
          for (const theme of ["light", "dark"]) {
            const origin = new URL(fixture.url).origin;
            await browser.send("Page.navigate", { url: "about:blank" });
            await browser.send("Network.clearBrowserCache");
            await browser.send("Network.setCookie", {
              name: "cardigan_session",
              value: fixture.token,
              url: origin,
              httpOnly: true,
              sameSite: "Strict",
            });
            await browser.send("Emulation.setDeviceMetricsOverride", {
              width,
              height: width === 1440 ? 900 : 844,
              deviceScaleFactor: 1,
              mobile: width === 390,
            });
            await browser.send("Emulation.setEmulatedMedia", {
              features: [
                { name: "prefers-color-scheme", value: theme },
                { name: "prefers-reduced-motion", value: "reduce" },
              ],
            });
            await browser.send("Page.navigate", {
              url: `${origin}/#/p/${fixture.project}/cards`,
            });
            await browser.evaluate(`new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error("board not ready")), 30000);
              const timer = setInterval(async () => {
                if (!document.querySelector(".board-card")) return;
                clearInterval(timer);
                await document.fonts.ready;
                await new Promise((r) => setTimeout(r, 1500));
                document.activeElement?.blur?.();
                clearTimeout(timeout);
                resolve();
              }, 20);
            })`);
            const name = `${label}-${fonts.label}-${width}-${theme}.png`;
            results[name] = await browser.evaluate(MEASURE);
            const { data } = await browser.send("Page.captureScreenshot", {
              format: "png",
            });
            shots[name] = Buffer.from(data, "base64");
            await writeFile(resolve(output, name), shots[name]);
          }
    } finally {
      await browser.close();
    }
  }
} finally {
  for (const { fixture } of servers) await fixture.close();
}

async function raw(png) {
  return sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}
async function diff(a, b) {
  const [left, right] = [await raw(a), await raw(b)];
  if (
    left.info.width !== right.info.width ||
    left.info.height !== right.info.height
  )
    return "size";
  let count = 0;
  for (let i = 0; i < left.data.length; i += 4)
    if (
      left.data[i] !== right.data[i] ||
      left.data[i + 1] !== right.data[i + 1] ||
      left.data[i + 2] !== right.data[i + 2]
    )
      count++;
  return count;
}
async function pair(a, b, file) {
  const [left, right] = [await sharp(a).metadata(), await sharp(b).metadata()];
  await sharp({
    create: {
      width: left.width + right.width + 16,
      height: Math.max(left.height, right.height),
      channels: 4,
      background: "#888888",
    },
  })
    .composite([
      { input: a, left: 0, top: 0 },
      { input: b, left: left.width + 16, top: 0 },
    ])
    .png()
    .toFile(resolve(output, file));
}
const diffs = {};
const [after, before] = builds.map((b) => b.label);
for (const fonts of fontSets)
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}`;
      if (before) {
        const a = shots[`${before}-${fonts.label}-${suffix}.png`];
        const b = shots[`${after}-${fonts.label}-${suffix}.png`];
        diffs[`${before}|${after} ${fonts.label} ${suffix}`] = await diff(a, b);
        await pair(a, b, `${before}-${after}-${fonts.label}-${suffix}.png`);
      }
      if (fontSets.length > 1 && fonts === fontSets[0]) {
        const other = fontSets[1].label;
        const a = shots[`${after}-${fonts.label}-${suffix}.png`];
        const b = shots[`${after}-${other}-${suffix}.png`];
        diffs[`${fonts.label}|${other} ${after} ${suffix}`] = await diff(a, b);
        await pair(a, b, `${after}-${fonts.label}-${other}-${suffix}.png`);
      }
    }
await writeFile(
  resolve(output, "measurements.json"),
  `${JSON.stringify(
    {
      sha: git("rev-parse", "HEAD"),
      dirty: git("status", "--porcelain") !== "",
      browser: version,
      viewport: "1440x900 / 390x844 (mobile), DPR 1, reduced motion",
      data: "apps/server/test-support/load-fixture.mjs: 210 synthetic cards (150 done, 60 in progress), 4200 events, 577 assignments; the board shows 10 per column",
      builds,
      fonts: fontSets,
      diffs,
      cases: results,
    },
    null,
    2,
  )}\n`,
);
console.log(JSON.stringify({ version, diffs }, null, 2));
