// C-1010: first-load bytes and "board response → cards in the DOM" on the
// synthetic load fixture (210 cards, 60 on the board; no dispatcher, no
// production data). Each build gets its own fixture server; samples alternate
// between the builds so machine load affects both alike.
//
//   node apps/web/test-support/c1010-load.mjs --json out.json \
//     [--build after=apps/web/dist --build before=<baseline dist>] \
//     [--samples 9] [--cpu 1] [--latency 60 --kbps 10000]
//
// Run from the repository root after `pnpm exec tsc -b` and the web builds.
// Installed fonts come from FONTCONFIG_FILE (see docs/plans/C-1010.md).
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadFixture } from "../../server/test-support/load-fixture.mjs";
import { chromium } from "./chromium.mjs";

const { values } = parseArgs({
  options: {
    build: { type: "string", multiple: true, default: ["after=apps/web/dist"] },
    samples: { type: "string", default: "9" },
    cpu: { type: "string", default: "1" },
    latency: { type: "string", default: "0" },
    kbps: { type: "string", default: "0" },
    json: { type: "string" },
  },
});
const samples = Number(values.samples);
const cpu = Number(values.cpu);
const latency = Number(values.latency);
const kbps = Number(values.kbps);
const builds = values.build.map((entry) => {
  const [label, dir] = entry.split("=");
  return { label, dir: resolve(dir) };
});

const PAGE_SCRIPT = `
  performance.setResourceTimingBufferSize(2000);
  window.c1010 = {};
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) window.c1010.lcp = entry.startTime;
  }).observe({ type: "largest-contentful-paint", buffered: true });
  new MutationObserver((records, observer) => {
    if (!document.querySelector(".board-card")) return;
    observer.disconnect();
    window.c1010.firstCard = performance.now();
    requestAnimationFrame(() => (window.c1010.cardFrame = performance.now()));
  }).observe(document, { childList: true, subtree: true });
`;
const COLLECT = `new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error("board not ready")), 30000);
  const timer = setInterval(async () => {
    if (window.c1010?.cardFrame === undefined) return;
    clearInterval(timer);
    await document.fonts.ready;
    await new Promise((r) => setTimeout(r, 1500));
    clearTimeout(timeout);
    const resources = performance.getEntriesByType("resource").map((r) => ({
      path: new URL(r.name).pathname + new URL(r.name).search,
      start: r.startTime, end: r.responseEnd,
      transfer: r.transferSize, body: r.encodedBodySize,
    }));
    const board = resources.find((r) => r.path.includes("/cards?") && r.path.includes("mode=board"));
    resolve({
      firstCard: window.c1010.firstCard,
      cardFrame: window.c1010.cardFrame,
      lcp: window.c1010.lcp,
      cards: document.querySelectorAll(".board-card").length,
      boardResponseEnd: board?.end,
      resources,
    });
  }, 20);
})`;

const servers = [];
let browser;
const reports = [];
try {
  for (const build of builds)
    servers.push({
      ...build,
      fixture: await loadFixture(undefined, { staticDir: build.dir }),
    });
  browser = await chromium();
  await browser.send("Network.enable");
  await browser.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  if (cpu > 1)
    await browser.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  if (latency || kbps)
    await browser.send("Network.emulateNetworkConditions", {
      offline: false,
      latency,
      downloadThroughput: kbps ? (kbps * 1000) / 8 : -1,
      uploadThroughput: kbps ? (kbps * 1000) / 8 : -1,
    });
  await browser.send("Page.addScriptToEvaluateOnNewDocument", {
    source: PAGE_SCRIPT,
  });
  for (let sample = 1; sample <= samples; sample++) {
    // Alternate which build goes first.
    const order = sample % 2 ? servers : servers.toReversed();
    for (const { label, fixture } of order)
      for (const cache of ["cold", "reload"]) {
        // "reload" opens the page again with a warm HTTP cache (as F5 does
        // for hashed assets); "cold" clears the cache first.
        await browser.send("Page.navigate", { url: "about:blank" });
        if (cache === "cold") await browser.send("Network.clearBrowserCache");
        // Cookies ignore the port: sign in to this build's server each time.
        await browser.send("Network.setCookie", {
          name: "cardigan_session",
          value: fixture.token,
          url: new URL(fixture.url).origin,
          httpOnly: true,
          sameSite: "Strict",
        });
        await browser.send("Page.navigate", {
          url: `${new URL(fixture.url).origin}/#/p/${fixture.project}/cards`,
        });
        const result = await browser.evaluate(COLLECT);
        const assets = result.resources.filter((r) =>
          /\.(js|css|woff2?)$/.test(r.path),
        );
        const fonts = assets.filter((r) => r.path.endsWith(".woff2"));
        const sum = (list) => list.reduce((n, r) => n + r.transfer, 0);
        reports.push({
          build: label,
          sample,
          cache,
          gap: result.firstCard - result.boardResponseEnd,
          gapFrame: result.cardFrame - result.boardResponseEnd,
          firstCard: result.firstCard,
          lcp: result.lcp,
          cards: result.cards,
          boardResponseEnd: result.boardResponseEnd,
          assetFiles: assets.length,
          assetTransfer: sum(assets),
          jsCssTransfer: sum(assets.filter((r) => !r.path.endsWith(".woff2"))),
          fontFiles: fonts.length,
          fontTransfer: sum(fonts),
          resources: result.resources,
        });
      }
  }
} finally {
  await browser?.close();
  for (const { fixture } of servers) await fixture.close();
}
const median = (list) => {
  const sorted = list.toSorted((a, b) => a - b);
  return +(sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(1);
};
const summary = {};
for (const { label } of builds)
  for (const cache of ["cold", "reload"]) {
    const group = reports.filter((r) => r.build === label && r.cache === cache);
    summary[`${label} ${cache}`] = Object.fromEntries(
      [
        "gap",
        "gapFrame",
        "firstCard",
        "lcp",
        "cards",
        "assetFiles",
        "assetTransfer",
        "jsCssTransfer",
        "fontFiles",
        "fontTransfer",
      ].map((key) => [key, median(group.map((r) => r[key]))]),
    );
  }
const output = {
  builds,
  fontconfig: process.env.FONTCONFIG_FILE ?? null,
  samples,
  cpu,
  latency,
  kbps,
  summary,
  reports,
};
console.log(JSON.stringify({ ...output, reports: undefined }, null, 2));
if (values.json)
  await writeFile(values.json, `${JSON.stringify(output, null, 2)}\n`);
