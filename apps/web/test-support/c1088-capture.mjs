// C-1088 evidence: an experiment card's “实验版本” list v1…v3 on synthetic
// data (c1088-fixture.tsx): C-70 in review (v1, v2 returned with the owner's
// words, v3 waiting for the owner) and C-71 done (v3 promoted, “按实验开开发卡”).
// 1440×1000 and 390×1000 × light/dark, the overview scrolled to the list,
// plus versions.json (what each version row reads). Local Vite only, no
// backend, no production data.
//
// node apps/web/test-support/c1088-capture.mjs <new dir>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
assert(process.argv[2], "Pass a new output directory");
const output = resolve(process.argv[2]);
await mkdir(output); // Never replace existing evidence.
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1088-fixture",
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c1088")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await s.transformIndexHtml(
              "/__c1088",
              '<!doctype html><html lang="zh-CN"><head><title>C-1088</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1088-fixture.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});
const read = `(() => {
  const section = document.querySelector('section[aria-label="实验版本"]');
  if (!section) return null;
  return {
    heading: section.querySelector('h2')?.textContent,
    versions: Array.from(section.querySelectorAll('article')).map((a) => ({
      label: a.getAttribute('aria-label'),
      title: a.querySelector('h3')?.textContent.trim(),
      facts: Array.from(a.querySelectorAll('dl > div')).map((d) => [d.querySelector('dt')?.textContent, d.querySelector('dd')?.textContent.trim()]),
      files: Array.from(a.querySelectorAll('[data-ui="attachment-tile"], figure, li')).map((f) => f.textContent.trim()).filter(Boolean),
    })),
    actions: Array.from(document.querySelectorAll('[aria-label="卡片状态"] button')).map((b) => b.textContent.trim()),
    scroll: { client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth },
  };
})()`;
const records = [];
let browser;
try {
  await server.listen();
  browser = await chromium({
    args: [
      "--run-all-compositor-stages-before-draw",
      "--disable-gpu",
      "--force-color-profile=srgb",
    ],
  });
  const { send, evaluate } = browser;
  const until = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (!(await evaluate(expression))) {
      assert(Date.now() < end, expression);
      await delay(40);
    }
  };
  const shoot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
      { flag: "wx" },
    );
  };
  const base = server.resolvedUrls.local[0];
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }],
      });
      for (const id of ["C-70", "C-71"]) {
        await send("Page.navigate", {
          url: `${base}__c1088?${id}-${width}-${theme}#/p/p-1/cards/${id}`,
        });
        await until(
          "!!document.querySelector('section[aria-label=\"实验版本\"] article')",
        );
        await evaluate("document.fonts.ready");
        await delay(500);
        const name = `${id}-${width}-${theme}`;
        await shoot(`${name}-top`);
        await evaluate(
          `document.querySelector('section[aria-label="实验版本"]').scrollIntoView({ block: 'start' })`,
        );
        await delay(300);
        await shoot(`${name}-versions`);
        records.push({ id, width, theme, ...(await evaluate(read)) });
      }
    }
  await writeFile(
    resolve(output, "versions.json"),
    `${JSON.stringify(
      {
        card: "C-1088",
        head: git("rev-parse", "HEAD"),
        dirty: git("status", "--porcelain").length > 0,
        data: "c1088-fixture.tsx: experiment C-70 (review, v3 waiting) and C-71 (done, v3 promoted), 3 versions each with patch, apk and screenshot; synthetic only",
        records,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
} finally {
  await browser?.close();
  await server.close();
}
