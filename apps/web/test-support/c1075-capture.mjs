// C-1075 evidence: unanswered story questions are tagged 待你回答, each has
// its own answer field, 提交 and 按推荐, 全部按推荐 heads the checklist, and
// 确认开卡 stays off with the missing questions listed until all are answered.
// At 1440/390 × light/dark it shoots the card list (reference page), the
// overview (proposal and checklist), the timeline checklist, a typed answer,
// a failed 按推荐 with its reason under the question, the retry, a submitted
// answer, and the overview once every question is answered, plus side-by-side
// images and measurements. Real mouse and key input through CDP.
// C1075_BASELINE_REF=<git ref> loads that ref's files and shoots only the
// overview and the open checklist. Synthetic fixture, local Vite only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
const baseline = process.env.C1075_BASELINE_REF;
const swapped = [
  "src/components/StoryDiscussion.tsx",
  "src/components/StoryProposal.tsx",
  "src/components/StoryOverview.tsx",
  "src/components/CardNextStep.tsx",
  "src/views/CardDetailPage.tsx",
  "src/components/layout/ChecklistLayout.tsx",
  "src/components/layout/ChecklistLayout.module.css",
];
const historical = new Map(
  baseline
    ? swapped.map((file) => [
        resolve(root, file),
        git("show", `${baseline}:apps/web/${file}`),
      ])
    : [],
);
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "c1075-fixture",
      enforce: "pre",
      load(id) {
        return historical.get(id.split("?")[0]);
      },
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__c1075")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await s.transformIndexHtml(
              "/__c1075",
              '<!doctype html><html lang="zh-CN"><head><title>C-1075</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/test-support/c1075-fixture.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});
const measure = `(() => {
  const px = (v) => Math.round(v * 100) / 100;
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return { x: px(r.x), y: px(r.y), width: px(r.width), height: px(r.height), right: px(r.right), bottom: px(r.bottom), fontSize: s.fontSize, lineHeight: s.lineHeight, color: s.color, fontWeight: s.fontWeight }; };
  const section = document.querySelector('[aria-label="需求澄清"]');
  const plan = document.querySelector('section[aria-label="拆解方案"]');
  const overview = document.querySelector('section[aria-label="问题清单"]');
  const visible = (el) => !!el && el.getBoundingClientRect().height > 0;
  const buttons = (root) => root ? Array.from(root.querySelectorAll('button')) : [];
  const items = visible(section) ? Array.from(section.querySelectorAll('fieldset > ol > li')) : [];
  const confirm = buttons(plan).find((b) => b.textContent.trim() === '确认开卡') ?? null;
  const waiting = confirm?.getAttribute('aria-describedby') ? document.getElementById(confirm.getAttribute('aria-describedby')) : null;
  return {
    checklist: visible(section) ? {
      heading: box(section.querySelector('h2')),
      panel: box(section.querySelector('fieldset')),
      acceptAll: box(buttons(section).find((b) => b.textContent.trim() === '全部按推荐')),
      items: items.map((li) => {
        const form = li.querySelector('form');
        const tag = li.querySelector('[data-ui="badge"]');
        const title = li.querySelector('strong');
        const ps = Array.from(li.querySelectorAll(':scope > p'));
        return {
          title: box(li.querySelector('strong')),
          text: li.querySelector('strong').textContent,
          tag: tag ? { text: tag.textContent.trim(), ...box(tag), gapAfterTitle: px(tag.getBoundingClientRect().left - title.getBoundingClientRect().right), wrapped: tag.getBoundingClientRect().top >= title.getBoundingClientRect().bottom - 1 } : null,
          lines: ps.map((p) => ({ text: p.textContent, ...box(p) })),
          answer: form ? {
            form: box(form),
            input: { value: form.querySelector('input').value, readOnly: form.querySelector('input').readOnly, ...box(form.querySelector('input')) },
            buttons: Array.from(form.querySelectorAll('button')).map((b) => ({ text: b.textContent.trim(), ariaDisabled: b.getAttribute('aria-disabled'), ...box(b) })),
          } : null,
          alert: li.querySelector('[role="alert"]')?.textContent ?? null,
        };
      }),
    } : null,
    proposal: visible(plan) ? {
      heading: box(plan.querySelector('h2')),
      confirm: confirm ? { disabled: confirm.disabled, opacity: getComputedStyle(confirm).opacity, ...box(confirm) } : null,
      change: box(buttons(plan).find((b) => b.textContent.trim() === '提修改意见')),
      waiting: waiting ? { text: waiting.textContent, links: Array.from(waiting.querySelectorAll('a')).map((a) => ({ text: a.textContent, href: a.getAttribute('href'), title: a.title })), ...box(waiting) } : null,
    } : null,
    overviewQuestions: visible(overview) ? Array.from(overview.querySelectorAll('li')).map((li) => li.textContent) : null,
    focus: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? null,
    document: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
  };
})()`;
const reference = `(() => {
  const px = (v) => Math.round(v * 100) / 100;
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return { x: px(r.x), y: px(r.y), width: px(r.width), height: px(r.height), fontSize: s.fontSize, lineHeight: s.lineHeight }; };
  return {
    title: box(document.querySelector('h1')),
    toolbarButton: box(document.querySelector('.ui-workspace button')),
    search: box(document.querySelector('input[type=search]')),
    body: box(document.body),
    document: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
  };
})()`;
const records = [];
let browser;
try {
  await server.listen();
  browser = await chromium({
    args: [
      "--run-all-compositor-stages-before-draw",
      "--disable-threaded-animation",
      "--disable-threaded-scrolling",
      "--disable-partial-raster",
      "--disable-gpu",
      "--force-color-profile=srgb",
      "--num-raster-threads=1",
    ],
  });
  const { send, evaluate } = browser;
  const version = (await send("Browser.getVersion")).product;
  const until = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (!(await evaluate(expression))) {
      assert(Date.now() < end, expression);
      await delay(40);
    }
  };
  const settled = async () => {
    await delay(200);
    await until("window.__c1075.state.pending === 0");
    await delay(400);
    await until("window.__c1075.state.pending === 0");
    await delay(200);
  };
  const shoot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(
      resolve(output, `${name}.png`),
      Buffer.from(data, "base64"),
      { flag: "wx" },
    );
  };
  const center = (selector, text, prefix) =>
    evaluate(
      `(() => { const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find((e) => (${JSON.stringify(text ?? null)} === null || e.textContent.trim() === ${JSON.stringify(text ?? null)}) && (${JSON.stringify(prefix ?? null)} === null || e.textContent.trim().startsWith(${JSON.stringify(prefix ?? null)}))); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
  const click = async (point) => {
    assert(point, "click target");
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        x: point.x,
        y: point.y,
        button: type === "mouseMoved" ? "none" : "left",
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
  };
  const type = async (text) => {
    await send("Input.insertText", { text });
    await delay(60);
  };
  // Below the sticky tab bar, with the section heading in view.
  const reveal = (label) =>
    evaluate(
      `(() => { const section = document.querySelector('section[aria-label=${JSON.stringify(label)}]'); const tabs = document.querySelector('[role="tablist"]'); section.scrollIntoView({ block: 'start' }); const delta = (tabs?.getBoundingClientRect().bottom ?? 48) + 16 - section.getBoundingClientRect().top; let el = section.parentElement; while (el && !(el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; (el ?? document.scrollingElement).scrollTop -= delta; })()`,
    );
  const blur = () => evaluate("document.activeElement?.blur()");
  const go = async (url) => {
    const navigated = send("Page.navigate", { url });
    await delay(300);
    await send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    await navigated;
  };
  const tab = async (name) => {
    await click(await center('[role="tab"]', null, name));
    await delay(300);
  };
  const within = (n) => `[aria-label="需求澄清"] form[aria-label="第 ${n} 题"]`;
  for (const width of [1440, 390]) {
    const height = 1000;
    for (const theme of ["light", "dark"]) {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }],
      });
      const base = server.resolvedUrls.local[0];
      const prefix = `${width}-${theme}`;
      const record = { width, height, theme, steps: [] };
      records.push(record);
      await go(`${base}__c1075?case=list-${prefix}#/p/p-1/cards?view=list`);
      await until(
        "document.readyState === 'complete' && !!document.querySelector('table')",
      );
      await evaluate("document.fonts.ready");
      await delay(300);
      record.reference = await evaluate(reference);
      await shoot(`reference-cards-${prefix}`);
      await go(`${base}__c1075?case=${prefix}&fail=1#/p/p-1/cards/C-1`);
      await until(
        "!!document.querySelector('section[aria-label=\"拆解方案\"]')",
      );
      await evaluate("document.fonts.ready");
      await settled();
      const step = async (name, label) => {
        await reveal(label);
        await delay(200);
        record.steps.push({ step: name, ...(await evaluate(measure)) });
        await shoot(`${prefix}-${name}`);
      };
      await step("01-overview", "拆解方案");
      await tab("时间线");
      await until(
        "document.querySelector('[aria-label=\"需求澄清\"]')?.getBoundingClientRect().height > 0",
      );
      await step("02-checklist-open", "需求澄清");
      if (baseline) continue;
      await reveal("需求澄清");
      await delay(200);
      await click(await center(`${within(4)} input`));
      await type("合成项目代号_日期.csv");
      await blur();
      await step("03-typed", "需求澄清");
      await click(await center(`${within(3)} button`, "按推荐"));
      await settled();
      await step("04-failed-under-question", "需求澄清");
      await click(await center(`${within(3)} button`, "按推荐"));
      await settled();
      await step("05-recommended", "需求澄清");
      await click(await center(`${within(4)} button`, "提交"));
      await settled();
      await step("06-answered", "需求澄清");
      await tab("概览");
      await step("07-overview-one-left", "拆解方案");
      await tab("时间线");
      await reveal("需求澄清");
      await delay(200);
      await click(await center(`${within(2)} button`, "按推荐"));
      await settled();
      await step("08-all-answered", "需求澄清");
      await tab("概览");
      await step("09-overview-confirmable", "拆解方案");
      record.writes = await evaluate("window.__c1075.state.writes");
    }
  }
  // Side by side with the reference page at the same width and theme.
  for (const record of records) {
    const prefix = `${record.width}-${record.theme}`;
    const names = baseline
      ? ["01-overview", "02-checklist-open"]
      : ["01-overview", "02-checklist-open", "09-overview-confirmable"];
    for (const name of names) {
      const images = await Promise.all(
        [`reference-cards-${prefix}`, `${prefix}-${name}`].map(async (n) =>
          (await readFile(resolve(output, `${n}.png`))).toString("base64"),
        ),
      );
      await send("Emulation.setDeviceMetricsOverride", {
        width: record.width * 2 + 16,
        height: record.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await go("about:blank");
      await delay(100);
      await evaluate(`(() => {
        document.body.style.cssText = 'margin:0;display:flex;gap:16px;background:#888';
        for (const src of ${JSON.stringify(images)}) { const img = new Image(); img.src = 'data:image/png;base64,' + src; img.style.display = 'block'; document.body.append(img); }
        return Promise.all(Array.from(document.images).map((i) => i.decode()));
      })()`);
      await delay(100);
      await shoot(`side-by-side-${prefix}-${name}`);
    }
  }
  await writeFile(
    resolve(output, "measurements.json"),
    `${JSON.stringify(
      {
        card: "C-1075",
        mode: baseline ? "baseline" : "delivery",
        baseline: baseline ? git("rev-parse", baseline) : null,
        head: git("rev-parse", "HEAD"),
        tree: git("rev-parse", "HEAD^{tree}"),
        dirty: git("status", "--porcelain").length > 0,
        browser: version,
        dpr: 1,
        fonts: [
          "Inter Variable",
          "Noto Sans SC Variable",
          "JetBrains Mono Variable",
        ],
        data: "c1075-fixture.tsx: 1 story card, proposal v1 (2 children) waiting, 1 checklist of 4 questions (1 answered, 1 legacy proposal default, 2 open), synthetic only",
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
