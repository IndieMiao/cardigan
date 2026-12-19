import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

// C-1043 evidence: 设置 → 高级 → 新建项目 (the record list; the progress
// drawer of a failed, a waiting and a finished creation, its 详情 unfolded;
// the create form) next to the cards list at the same width and theme, with
// side-by-side images. Synthetic fixture only (c1043-fixture.tsx; `--before`
// uses the C-1044 fixture and shows 项目模板, the closest panel before this
// card). No backend, live data or real command.
// Usage: node c1043-capture.mjs <output-dir> [--before]
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c1043");
const before = process.argv.includes("--before");
const fixture = before ? "c1044-fixture.tsx" : "c1043-fixture.tsx";
await mkdir(output, { recursive: true });
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1043-fixture",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (!request.url?.startsWith("/__c1043")) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(
              "/__c1043",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/${fixture}"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
const report = { mode: before ? "before" : "after", fixture, scenes: {} };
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
  const run = (fn, ...args) =>
    evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
  const until = async (expression) => {
    const deadline = Date.now() + 15000;
    while (!(await evaluate(expression))) {
      assert(Date.now() < deadline, `Timed out: ${expression}`);
      await delay(40);
    }
  };
  const settle = () =>
    run(async () => {
      await document.fonts.ready;
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
    });
  const measure = () =>
    run(() => {
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e);
        return {
          text: e.textContent.trim().slice(0, 24),
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
        };
      };
      const nav = document.querySelector("nav[aria-label='设置分栏']");
      const content = document.querySelector(
        "[data-settings-content]:not([hidden])",
      );
      const limit = content
        ? content.getBoundingClientRect().right + 0.5
        : innerWidth;
      const start = content ? content.getBoundingClientRect().left - 0.5 : 0;
      const overflowing = [...(content?.querySelectorAll("*") ?? [])]
        .filter((e) => {
          if (e.closest("[hidden]")) return false;
          const r = e.getBoundingClientRect();
          return r.width > 0 && (r.right > limit || r.left < start);
        })
        .slice(0, 8)
        .map(box);
      const table = (content ?? document).querySelector("table");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        pageTitle: box(document.querySelector(".ui-page-header h1")),
        nav: box(nav),
        navItems: [...(nav?.querySelectorAll("button") ?? [])]
          .filter((b) => !b.closest("[hidden]"))
          .map((b) => ({
            ...box(b),
            current: b.getAttribute("aria-current"),
            expanded: b.getAttribute("aria-expanded"),
          })),
        panelTitle: box(content?.querySelector("h2")),
        panelAction: box(content?.querySelector("h2 ~ div button")),
        tableHead: box(table?.querySelector("th")),
        tableCell: box(table?.querySelector("tbody td")),
        tableLink: box(table?.querySelector("tbody td button")),
        status: box(table?.querySelector("tbody [data-record=aside] *")),
        content: box(content),
        overflowing,
      };
    });
  const shoot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
  };
  let width;
  let theme;
  const open = async (hash, ready) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c1043${hash}`,
    });
    await until(ready);
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await settle();
  };
  const page = async (name) => {
    await run(() => window.scrollTo(0, 0));
    await settle();
    report.scenes[name] = { metrics: await measure() };
    assert.equal(
      report.scenes[name].metrics.scrollWidth,
      report.scenes[name].metrics.innerWidth,
      `${name}: horizontal overflow`,
    );
    await shoot(name);
  };
  const drawerFacts = () =>
    run(() => {
      const d = document.querySelector("[role=dialog]");
      const r = d.getBoundingClientRect();
      const font = (e) => {
        if (!e) return null;
        const s = getComputedStyle(e),
          b = e.getBoundingClientRect();
        return {
          text: e.textContent.trim().slice(0, 24),
          font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
          x: Math.round(b.left * 10) / 10,
          y: Math.round(b.top * 10) / 10,
          w: Math.round(b.width * 10) / 10,
          h: Math.round(b.height * 10) / 10,
        };
      };
      const seen = (e) =>
        !e.closest("[hidden]") && e.getBoundingClientRect().width > 0;
      const body = d.querySelector("article");
      const limit = body ? body.getBoundingClientRect().right + 0.5 : r.right;
      return {
        drawer: { x: r.left, y: r.top, w: r.width, h: r.height },
        drawerScrollWidth: d.scrollWidth,
        drawerClientWidth: d.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        title: font(d.querySelector("h2")),
        headerActions: [...d.querySelectorAll(".drawer-actions button")]
          .filter(seen)
          .map((b) => ({
            name: b.getAttribute("aria-label") ?? b.textContent.trim(),
            ...font(b),
          })),
        sections: [...d.querySelectorAll("section h3, fieldset > legend")]
          .filter(seen)
          .map((h) => h.textContent.trim()),
        facts: [...d.querySelectorAll("dt")]
          .filter(seen)
          .map((t) => t.textContent.trim()),
        firstSection: font(d.querySelector("section h3")),
        fact: font(d.querySelector("dd")),
        label: font(d.querySelector("form label")),
        input: font(d.querySelector("form input")),
        primary: font(d.querySelector("form button[type=submit]")),
        stepRows: [...d.querySelectorAll("[data-settings-row]")]
          .filter(seen)
          .map((row) => ({
            ...font(row),
            status: row.querySelector(".status")?.textContent.trim() ?? null,
          })),
        statusTag: font(d.querySelector("[data-settings-row] .status")),
        stepDescription: font(d.querySelector("[data-settings-row] p")),
        installLink: font(d.querySelector("[data-settings-row] a")),
        warning: font(d.querySelector("article [class*=notice]")),
        inputs: [...d.querySelectorAll("form input, form [role=combobox]")]
          .filter(seen)
          .map(font),
        overflowing: [...(body?.querySelectorAll("*") ?? [])]
          .filter((e) => seen(e) && e.getBoundingClientRect().right > limit)
          .slice(0, 8)
          .map(font),
      };
    });
  const drawer = async (name, trigger, after) => {
    await run((text) => {
      const target = [
        ...document.querySelectorAll("[data-settings-content] button"),
      ].find((b) => b.offsetParent && b.textContent.trim() === text);
      if (!target) throw new Error(`Missing trigger: ${text}`);
      target.click();
    }, trigger);
    await until(
      "!!document.querySelector('[role=dialog] section, [role=dialog] form')",
    );
    if (after) await after();
    await delay(300);
    await settle();
    report.scenes[name] = { drawer: await drawerFacts() };
    assert.equal(
      report.scenes[name].drawer.scrollWidth,
      width,
      `${name}: horizontal overflow`,
    );
    await shoot(name);
  };
  const unfold = async (name) => {
    const folded = await run(() => {
      const toggle = [
        ...document.querySelectorAll(
          "[role=dialog] button[aria-expanded=false]",
        ),
      ].find((b) => b.textContent.trim() === "详情");
      toggle?.click();
      return !!toggle;
    });
    assert(folded, `${name}: no folded 详情`);
    await delay(150);
    await settle();
    report.scenes[name] = { drawer: await drawerFacts() };
    await shoot(name);
  };
  const click = (text) =>
    run((text) => {
      const target = [
        ...document.querySelectorAll("[role=dialog] button"),
      ].find((b) => b.offsetParent && b.textContent.trim() === text);
      if (!target) throw new Error(`Missing button: ${text}`);
      target.click();
    }, text);
  // Two screenshots of the same width and theme side by side (cards | page),
  // composed in this browser from the PNGs just written.
  const pair = async (name, left, right) => {
    const images = await Promise.all(
      [left, right].map(async (file) =>
        (await readFile(resolve(output, `${file}.png`))).toString("base64"),
      ),
    );
    await send("Emulation.setDeviceMetricsOverride", {
      width: width * 2 + 16,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await run(
      async (images, gap) => {
        document.body.style.cssText = `margin:0;display:flex;gap:${gap}px;background:#888`;
        await Promise.all(
          images.map(
            (data) =>
              new Promise((done) => {
                const img = document.createElement("img");
                img.onload = done;
                img.src = `data:image/png;base64,${data}`;
                document.body.append(img);
              }),
          ),
        );
      },
      images,
      16,
    );
    await settle();
    await shoot(name);
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
  };
  const settingsReady =
    "!!document.querySelector(\"nav[aria-label='设置分栏']\") && !!document.querySelector('[data-settings-content]:not([hidden]) table tbody tr')";
  for (width of [1440, 390])
    for (theme of ["light", "dark"]) {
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
      const tag = `${width}-${theme}`;
      await open(
        "#/p/p-1/list",
        "!!document.querySelector('main table tbody tr')",
      );
      await page(`cards-${tag}`);
      const panel = before ? "project-templates" : "project-new";
      await open(`#/p/p-1/settings?tab=${panel}`, settingsReady);
      await page(`panel-${tag}`);
      await pair(`pair-${tag}`, `cards-${tag}`, `panel-${tag}`);
      if (before) continue;
      await open(`#/p/p-1/settings?tab=${panel}`, settingsReady);
      await drawer(`failed-${tag}`, "Alpha 商城");
      await open(`#/p/p-1/settings?tab=${panel}`, settingsReady);
      await drawer(`waiting-${tag}`, "Beta 看板");
      await unfold(`waiting-${tag}-details`);
      await open(`#/p/p-1/settings?tab=${panel}`, settingsReady);
      await drawer(`done-${tag}`, "Gamma 工具");
      await open(`#/p/p-1/settings?tab=${panel}`, settingsReady);
      await drawer(`create-${tag}`, "新建项目", async () => {
        await until(
          "[...document.querySelectorAll('[role=dialog] form [role=combobox]')].some((c) => c.textContent.includes('通用'))",
        );
      });
      await pair(`pair-create-${tag}`, `cards-${tag}`, `create-${tag}`);
    }
} finally {
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser?.close();
  await server.close();
}
