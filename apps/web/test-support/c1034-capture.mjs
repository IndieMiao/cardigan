import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "./chromium.mjs";

// C-1034 evidence: the settings first screen, the folded "高级" navigation and
// the machine, launch profile, Provider and role drawers, with visible control
// counts. Synthetic fixture only (c1034-fixture.tsx), no backend or live data.
// Usage: node c1034-capture.mjs <output-dir>
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? "../../artifacts/c1034");
await mkdir(output, { recursive: true });
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1034-fixture",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (!request.url?.startsWith("/__c1034")) return next();
          response.setHeader("Content-Type", "text/html");
          response.end(
            await server.transformIndexHtml(
              "/__c1034",
              `<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1034-fixture.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
const report = { scenes: {} };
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
  /** Visible controls in a scope: buttons, inputs and switches counted apart. */
  const counts = (scope) =>
    run((scope) => {
      const area = scope ? document.querySelector(scope) : document.body;
      const seen = (e) =>
        !e.closest("[hidden]") &&
        e.checkVisibility({ visibilityProperty: true }) &&
        e.getBoundingClientRect().width > 0;
      const all = (selector) =>
        [...(area?.querySelectorAll(selector) ?? [])].filter(seen);
      const inViewport = (list) =>
        list.filter((e) => {
          const r = e.getBoundingClientRect();
          return r.bottom > 0 && r.top < innerHeight;
        }).length;
      const buttons = all(
        "button:not([role=switch]), [role=button], a[data-ui=button]",
      );
      const inputs = all(
        "input:not([type=hidden]):not([aria-hidden=true]), textarea, [role=combobox]",
      );
      const switches = all("[role=switch]");
      return {
        buttons: buttons.length,
        inputs: inputs.length,
        switches: switches.length,
        viewport: {
          buttons: inViewport(buttons),
          inputs: inViewport(inputs),
          switches: inViewport(switches),
        },
        buttonNames: buttons.map(
          (b) => b.getAttribute("aria-label") ?? b.textContent.trim(),
        ),
      };
    }, scope);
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
        groupTitle: box(content?.querySelector("h3")),
        row: box(content?.querySelector("[data-settings-row]")),
        switch: box(content?.querySelector("[role='switch']")),
        content: box(content),
        overflowing,
      };
    });
  const shoot = async (name, full = false) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
    );
    if (!full) return;
    const { cssContentSize } = await send("Page.getLayoutMetrics");
    const width = await evaluate("innerWidth");
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width,
        height: Math.ceil(cssContentSize.height),
        scale: 1,
      },
    });
    await writeFile(
      resolve(output, `${name}-full.png`),
      Buffer.from(shot.data, "base64"),
    );
  };
  const page = async (name) => {
    await run(() => window.scrollTo(0, 0));
    await settle();
    report.scenes[name] = {
      metrics: await measure(),
      controls: await counts("main"),
    };
    assert.equal(
      report.scenes[name].metrics.scrollWidth,
      report.scenes[name].metrics.innerWidth,
      `${name}: horizontal overflow`,
    );
    await shoot(name, true);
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
      return {
        drawer: { x: r.left, y: r.top, w: r.width, h: r.height },
        drawerScrollWidth: d.scrollWidth,
        drawerClientWidth: d.clientWidth,
        drawerScrollHeight: [...d.querySelectorAll("*")].reduce(
          (m, e) => Math.max(m, e.scrollHeight),
          0,
        ),
        scrollWidth: document.documentElement.scrollWidth,
        title: font(d.querySelector("h2")),
        headerActions: [...d.querySelectorAll(".drawer-actions button")]
          .filter(seen)
          .map((b) => ({
            name: b.getAttribute("aria-label") ?? b.textContent.trim(),
            ...font(b),
          })),
        sections: [...d.querySelectorAll("section h3")]
          .filter(seen)
          .map((h) => h.textContent.trim()),
        facts: [...d.querySelectorAll("dt")]
          .filter(seen)
          .map((t) => t.textContent.trim()),
        firstSection: font(d.querySelector("section h3")),
        detailsToggle: font(
          [...d.querySelectorAll("button[aria-expanded]")].find(
            (b) => b.textContent.trim() === "详情",
          ),
        ),
      };
    });
  const drawer = async (name, hash, ready, trigger) => {
    await open(hash, ready);
    await run((text) => {
      const target = [...document.querySelectorAll("main button")].find(
        (b) => b.offsetParent && b.textContent.trim() === text,
      );
      if (!target) throw new Error(`Missing trigger: ${text}`);
      target.click();
    }, trigger);
    await until(
      "!!document.querySelector('[role=dialog] section, [role=dialog] dl')",
    );
    await delay(300);
    await settle();
    report.scenes[name] = {
      drawer: await drawerFacts(),
      controls: await counts("[role=dialog]"),
    };
    await shoot(name);
    // Unfolded "详情" (after the change): the same drawer opened up.
    const folded = await run(() => {
      const toggle = [
        ...document.querySelectorAll(
          "[role=dialog] button[aria-expanded=false]",
        ),
      ].find((b) => b.textContent.trim() === "详情");
      toggle?.click();
      return !!toggle;
    });
    if (folded) {
      await delay(150);
      await settle();
      report.scenes[`${name}-details`] = {
        drawer: await drawerFacts(),
        controls: await counts("[role=dialog]"),
      };
      await shoot(`${name}-details`);
    }
  };
  let width;
  let theme;
  const open = async (hash, ready) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("location.href === 'about:blank'");
    await send("Page.navigate", {
      url: `${server.resolvedUrls.local[0]}__c1034${hash}`,
    });
    await until(ready);
    await run((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await settle();
  };
  const settingsReady =
    "!!document.querySelector(\"nav[aria-label='设置分栏']\") && !!document.querySelector('[data-settings-content]:not([hidden]) [data-settings-row], [data-settings-content]:not([hidden]) table')";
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
      await open("#/p/p-1/settings", settingsReady);
      await page(`home-${tag}`);
      const advanced = await run(() => {
        const toggle = [
          ...document.querySelectorAll(
            "nav[aria-label='设置分栏'] button[aria-expanded=false]",
          ),
        ].find((b) => b.textContent.trim() === "高级");
        toggle?.click();
        return !!toggle;
      });
      if (advanced) {
        await until(
          "!!document.querySelector(\"nav[aria-label='设置分栏'] button[aria-expanded=true]\")",
        );
        await page(`advanced-${tag}`);
      }
      await open("#/p/p-1/settings?tab=preferences", settingsReady);
      await page(`preferences-${tag}`);
      const tableReady =
        "!!document.querySelector('[data-settings-content]:not([hidden]) table tbody tr')";
      await drawer(
        `machine-${tag}`,
        "#/p/p-1/settings?tab=machines",
        tableReady,
        "本机",
      );
      await drawer(
        `profile-${tag}`,
        "#/p/p-1/settings?tab=models",
        tableReady,
        "claude-opus",
      );
      await drawer(
        `provider-${tag}`,
        "#/p/p-1/settings?tab=models",
        tableReady,
        "anthropic",
      );
      await drawer(
        `role-${tag}`,
        "#/p/p-1/settings?tab=roles",
        tableReady,
        "开发工程师",
      );
    }
} finally {
  await writeFile(
    resolve(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser?.close();
  await server.close();
}
