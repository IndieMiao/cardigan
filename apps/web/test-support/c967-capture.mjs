// C-967 evidence: audio attachments played in place in the card attachments
// tab, the timeline comments, an open decision and Needs You, plus the card
// list (the reference page) at the same width and theme. Synthetic fixture
// only (c967-fixture.tsx); the sounds are sine tones made here with the
// worker's ffmpeg. No backend, database or production records.
// Usage: CHROMIUM_PATH=... node test-support/c967-capture.mjs <output-dir> [before-dir]
// With a before-dir (the same script run on the baseline) it also writes
// before|after side-by-side images and per-image pixel differences.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "c967-evidence");
const before = process.argv[3] ? resolve(process.argv[3]) : undefined;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sharp = createRequire(resolve(root, "../server/package.json"))("sharp");

// One deterministic screenshot-like image, and three sine-tone sounds.
const images = {
  "F-4": await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="900"><rect width="1440" height="900" fill="#1b1f24"/><rect width="1440" height="54" fill="#2d6cdf"/><circle cx="1000" cy="500" r="160" fill="#c0843d"/></svg>',
    ),
  )
    .resize({ width: 320, height: 320, fit: "inside" })
    .png()
    .toBuffer(),
};
const tone = (args) =>
  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-f", "lavfi", ...args, "-"],
    { maxBuffer: 16 * 1024 * 1024 },
  );
const sounds = {
  "F-1": [
    "audio/wav",
    tone([
      "-i",
      "sine=frequency=440:duration=0.6:sample_rate=44100",
      "-ac",
      "1",
      "-f",
      "wav",
      "-bitexact",
    ]),
  ],
  "F-2": [
    "audio/ogg",
    tone([
      "-i",
      "sine=frequency=220:duration=12:sample_rate=48000",
      "-ac",
      "2",
      "-c:a",
      "libvorbis",
      "-f",
      "ogg",
      "-bitexact",
    ]),
  ],
  "F-3": [
    "audio/mpeg",
    tone([
      "-i",
      "sine=frequency=880:duration=0.2:sample_rate=44100",
      "-c:a",
      "libmp3lame",
      "-f",
      "mp3",
      "-bitexact",
    ]),
  ],
};
const server = await createServer({
  root,
  logLevel: "error",
  // Fonts resolve through the workspace store, which a baseline worktree
  // used for the before images reaches by symlink.
  server: { host: "127.0.0.1", port: 0, fs: { strict: false } },
  plugins: [
    {
      name: "c967-fixture",
      enforce: "pre",
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          const file =
            /^\/api\/projects\/p-1\/attachments\/(F-\d)(?:\/thumbnail)?(?:\?.*)?$/.exec(
              req.url ?? "",
            );
          const sound = file && sounds[file[1]];
          if (sound) {
            // Inline with single ranges, as the Workbench serves audio.
            const [mime, bytes] = sound;
            const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
            res.setHeader("Content-Type", mime);
            res.setHeader("Accept-Ranges", "bytes");
            res.setHeader("Cache-Control", "no-store");
            if (range) {
              const start = range[1] ? Number(range[1]) : 0;
              const end = range[2]
                ? Math.min(Number(range[2]), bytes.length - 1)
                : bytes.length - 1;
              res.statusCode = 206;
              res.setHeader(
                "Content-Range",
                `bytes ${start}-${end}/${bytes.length}`,
              );
              res.end(bytes.subarray(start, end + 1));
              return;
            }
            res.end(bytes);
            return;
          }
          if (file) {
            const bytes = images[file[1]];
            res.setHeader("Cache-Control", "no-store");
            if (!bytes) {
              res.statusCode = 404;
              res.end();
              return;
            }
            res.setHeader("Content-Type", "image/png");
            res.end(bytes);
            return;
          }
          if (!req.url?.startsWith("/__c967")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await s.transformIndexHtml(
              "/__c967",
              '<!doctype html><html lang="zh-CN"><head><title>音频附件</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c967-fixture.tsx"></script></body></html>',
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
      "--autoplay-policy=user-gesture-required",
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
  // Fonts, images and every player's metadata (its duration) are in.
  const settle = () =>
    run(async () => {
      await document.fonts.ready;
      document.activeElement?.blur();
      const ready = (el, ok, done) =>
        done(el)
          ? null
          : new Promise((r) => {
              el.addEventListener(ok, r, { once: true });
              el.addEventListener("error", r, { once: true });
            });
      await Promise.race([
        Promise.all([
          ...[...document.images].map((img) =>
            ready(img, "load", (i) => i.complete),
          ),
          ...[...document.querySelectorAll("audio")].map((a) =>
            ready(a, "loadedmetadata", (e) => e.readyState >= 1),
          ),
        ]),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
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
      url: `${server.resolvedUrls.local[0]}__c967${hash}`,
    });
    await until(
      "document.readyState === 'complete' && !!document.querySelector('#root > *')",
    );
  };
  const tab = (label) =>
    run((label) => {
      const tab = [...document.querySelectorAll("[role=tab]")].find((t) =>
        t.textContent.startsWith(label),
      );
      tab.click();
      return !!tab;
    }, label);
  const measure = () =>
    run(() => {
      const px = (v) => Math.round(Number.parseFloat(v) * 100) / 100;
      const box = (e) => {
        const r = e.getBoundingClientRect();
        return { x: px(r.x), y: px(r.y), w: px(r.width), h: px(r.height) };
      };
      const text = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e);
        return {
          text: e.textContent,
          font: s.fontSize,
          line: s.lineHeight,
          weight: s.fontWeight,
          color: s.color,
          box: box(e),
          scrollWidth: e.scrollWidth,
          clientWidth: e.clientWidth,
        };
      };
      const visible = (e) =>
        !e.closest("[hidden]") && e.getBoundingClientRect().width > 0;
      const where = (e) =>
        e.closest("[data-needs-row]")
          ? "needs-you"
          : e.closest("[aria-label='拍板附件']")
            ? "decision"
            : e.closest("[data-card-panel]")?.id.endsWith("attachments")
              ? "attachments-tab"
              : "timeline";
      const tiles = [
        ...document.querySelectorAll("[data-ui=attachment-tile]"),
      ].filter(visible);
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        tiles: tiles.map((li) => {
          const audio = li.querySelector("audio");
          const media = li.querySelector("[data-attachment-media]");
          return {
            where: where(li),
            id: li.dataset.attachmentId,
            kind: li.dataset.kind,
            box: box(li),
            media: media && box(media),
            name: text(li.querySelector("[data-attachment-name]")),
            meta: text(li.querySelector("[data-attachment-meta]")),
            audio: audio && {
              box: box(audio),
              controls: audio.controls,
              autoplay: audio.autoplay,
              paused: audio.paused,
              preload: audio.preload,
              readyState: audio.readyState,
              duration: Math.round(audio.duration * 1000) / 1000,
              label: audio.getAttribute("aria-label"),
            },
            duration: text(li.querySelector(".ui-audio-player-duration")),
            icon: (() => {
              const i = li.querySelector(".ui-audio-player-icon");
              return i && box(i);
            })(),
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
  const scrollTo = (selector) =>
    run(
      (selector) =>
        document.querySelector(selector)?.scrollIntoView({ block: "start" }),
      selector,
    );

  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      const suffix = `${width}-${theme}.png`;
      await open(width, theme, "#/p/p-1/cards?view=list");
      await until("!!document.querySelector('.card-table')");
      await record(`list-${suffix}`);
      await open(width, theme, "#/p/p-1/cards/C-1");
      await until("!!document.querySelector('[role=tab]')");
      await tab("附件");
      await until(
        "!!document.querySelector('[data-card-panel][id$=attachments]:not([hidden]) li')",
      );
      await run(() => window.scrollTo(0, 0));
      await record(`attachments-${suffix}`);
      await tab("时间线");
      await until(
        "!!document.querySelector('[data-card-panel][id$=timeline]:not([hidden]) [aria-label=拍板附件]')",
      );
      await scrollTo("#entry-C-1\\#3, [id='entry-C-1#3']");
      await record(`timeline-${suffix}`);
      await open(width, theme, "#/p/p-1/needs-you");
      await until("!!document.querySelector('[data-needs-row]')");
      await run(() =>
        document
          .querySelector(
            "[role=tabpanel]:not([hidden]) [data-needs-row] [aria-expanded=false]",
          )
          ?.click(),
      );
      await until(
        "!!document.querySelector('[data-needs-row] [aria-label=拍板附件]')",
      );
      await scrollTo("[data-needs-row]");
      await record(`needs-you-${suffix}`);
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
  const canvas = (fn, ...args) =>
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
    canvas(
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
      await writeFile(
        resolve(output, `reference-${suffix}`),
        Buffer.from(
          await pair(shots[`list-${suffix}`], shots[`attachments-${suffix}`]),
          "base64",
        ),
      );
    }
  const diffs = {};
  if (before) {
    for (const name of Object.keys(shots)) {
      const old = (await readFile(resolve(before, name))).toString("base64");
      diffs[name] = await canvas(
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
  }
  await writeFile(
    resolve(output, "measurements.json"),
    `${JSON.stringify(
      {
        sha: git("rev-parse", "HEAD"),
        tree: git("rev-parse", "HEAD^{tree}"),
        dirty: git("status", "--porcelain") !== "",
        browser: version,
        ffmpeg: execFileSync("ffmpeg", ["-version"], {
          encoding: "utf8",
        }).split("\n")[0],
        viewport:
          "1440x1000 / 390x1000, DPR 1, fonts Inter / Noto Sans SC (fontsource)",
        data: "c967-fixture.tsx: 1 card, 5 attachments (wav 0.6 s mono, ogg 12 s stereo, mp3 0.2 s without recorded measurements, 1 PNG, 1 PDF), 2 comments, 1 open decision naming wav+ogg+png, the same decision in Needs You",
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
