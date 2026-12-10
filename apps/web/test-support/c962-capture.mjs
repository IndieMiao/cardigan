// C-962 evidence: timeline headers (time at the top right, retracted mark
// beside it) and the signed-in member's own comments. Synthetic fixture only
// (c962-fixture.tsx); no backend, database or production records.
// Usage: CHROMIUM_PATH=... node test-support/c962-capture.mjs <output-dir> [before|after] [before-dir]
// For `before`, first check out the baseline's apps/web/src
// (`git checkout <base> -- apps/web/src`; CSS imports are read from disk),
// then restore it with `git checkout HEAD -- apps/web/src`.
// With a before-dir (the `before` run's output) it also writes before|after
// side-by-side images and per-image pixel differences. Every run writes the
// timeline beside the card list (the reference page) at the same width and theme.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c962-evidence");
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
      name: "c962-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c962")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__c962",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c962-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
const results = [];
const shots = {};
let browser;
try {
  await mkdir(output, { recursive: true });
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
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c962${hash}`,
    });
    await until(
      "document.readyState === 'complete' && !!document.querySelector('#root > *')",
    );
    await run((theme) => {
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
      const font = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e);
        return { size: s.fontSize, line: s.lineHeight, color: s.color };
      };
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        entries: [...document.querySelectorAll(".timeline-entry")]
          .filter((li) => li.querySelector(".timeline-head"))
          .map((li) => {
            const head = li.querySelector(".timeline-head");
            const actor = head.querySelector(".timeline-identity");
            const avatar = actor?.querySelector(".employee-avatar, img, svg");
            const name = actor?.querySelector("strong");
            const when = head.querySelector(".timeline-when");
            const time = when?.querySelector("time");
            const mark = when?.querySelector(".timeline-retracted-label");
            const conclusion = head.querySelector(".timeline-conclusion");
            const s = getComputedStyle(li);
            const visible = (e) => {
              if (!e) return false;
              const r = e.getBoundingClientRect();
              return r.bottom > 0 && r.top < innerHeight;
            };
            return {
              id: li.id,
              type: li.dataset.timelineType,
              inViewport: visible(head),
              entry: box(li),
              entryStyle: {
                background: s.backgroundColor,
                borderLeft: `${s.borderLeftWidth} ${s.borderLeftColor}`,
                boxShadow: s.boxShadow,
                paddingLeft: s.paddingLeft,
              },
              head: box(head),
              headScrollWidth: head.scrollWidth,
              headClientWidth: head.clientWidth,
              actor: box(actor),
              avatar: box(avatar),
              name: box(name),
              when: box(when),
              whenFont: font(when),
              whenText: when?.textContent,
              timeTitle: time?.title ?? null,
              mark: mark
                ? {
                    text: mark.textContent,
                    box: box(mark),
                    color: getComputedStyle(mark).color,
                  }
                : null,
              conclusion: box(conclusion),
              trail: box(
                when?.parentElement !== head ? when?.parentElement : null,
              ),
              actorLines: actor
                ? Math.round(actor.getBoundingClientRect().height / 32)
                : null,
              timeRightGap:
                head && when
                  ? px(
                      head.getBoundingClientRect().right -
                        when.getBoundingClientRect().right,
                    )
                  : null,
              timeSameRowAsActor:
                actor && when
                  ? Math.abs(
                      actor.getBoundingClientRect().top -
                        when.getBoundingClientRect().top,
                    ) < 1
                  : null,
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
  const record = async (name) => {
    await settle();
    await delay(200);
    const metrics = await measure();
    assert(!metrics.overflow, `${name}: page overflows`);
    await shot(name);
    results.push({ name, ...metrics });
    console.log(`Captured ${name}`);
    return metrics;
  };

  for (const width of [1440, 800, 761, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      // The reference page at the same width and theme.
      await open(width, theme, "#/p/p-1/cards?view=list");
      await until("!!document.querySelector('.card-table')");
      await record(`list-${suffix}`);
      await open(width, theme, "#/p/p-1/cards/C-1");
      await until("!!document.querySelector('[role=tab]')");
      await run(() =>
        [...document.querySelectorAll("[role=tab]")]
          .find((t) => t.textContent?.startsWith("时间线"))
          ?.click(),
      );
      await until("document.querySelectorAll('.timeline-entry').length >= 10");
      // Upper part: own comment, long-named delivery, own retracted comment,
      // PM and Agent comments, another member's comment.
      const top = () =>
        run(() =>
          document
            .getElementById("entry-C-1#8")
            ?.scrollIntoView({ block: "start" }),
        );
      await top();
      await settle();
      await top();
      await delay(200);
      let metrics = await measure();
      assert(!metrics.overflow, `timeline-${suffix}: page overflows`);
      await shot(`timeline-${suffix}`);
      results.push({ name: `timeline-${suffix}`, ...metrics });
      console.log(`Captured timeline-${suffix}`);
      // Lower part: review, delivery, retracted comment, own comment.
      const lower = () =>
        run(() =>
          document
            .getElementById("entry-C-1#5")
            ?.scrollIntoView({ block: "start" }),
        );
      await lower();
      await settle();
      await lower();
      await delay(200);
      metrics = await measure();
      assert(!metrics.overflow, `records-${suffix}: page overflows`);
      await shot(`records-${suffix}`);
      results.push({ name: `records-${suffix}`, ...metrics });
      console.log(`Captured records-${suffix}`);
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
  for (const width of [1440, 800, 761, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      for (const page of ["timeline", "records"])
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
        viewport: "1440x1000 / 800x1000 / 761x1000 / 390x1000, DPR 1",
        fonts:
          "Inter Variable, Noto Sans SC Variable, JetBrains Mono Variable (lockfile)",
        data: "c962-fixture.tsx: 1 card, 10 timeline entries (3 by the signed-in member M-1 one retracted, 1 by member M-2, 3 Agent/PM comments one retracted, 2 deliveries one by a long-named author, 1 review); fixed clock 2026-01-01 00:00 UTC",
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
