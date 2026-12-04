import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import { card, cardDetail, fakeClient, NOW } from "../src/testing/fixtures.js";
import { fakeMemory, seedAsset } from "../src/testing/memory-fixture.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-885 synthetic data: the page-skeleton's seven cards (cards page beside
// it) and a project memory of 7 entries in 3 key groups — 6 active (rule /
// reference / fact; pinned / on_match / on_demand), 1 retired — with 3
// reference images, one PM-stage proposal, one owner-stage proposal (images
// changed), one stale proposal and one entry past its review date. The memory
// API is answered in the page by the same in-memory stand-in the tests use
// (domain transitions, no server or database).
Date.now = () => new Date(NOW).getTime();
const statuses = [
  "todo",
  "in_progress",
  "review",
  "awaiting_merge",
  "backlog",
  "cancelled",
  "done",
] as const;
const cards = statuses.map((status, i) => ({
  ...card,
  id: `C-${i + 1}`,
  title:
    i === 1 ? "核对卡片页工具栏、长标题与下一步负责人" : `示例任务 ${i + 1}`,
  status,
  waiting_on: [],
  why: "等待下一步处理",
  priority: i % 5,
  attachment_count: i,
}));

const at = (minutes: number) =>
  new Date(new Date(NOW).getTime() - minutes * 60000).toISOString();
const memory = fakeMemory({
  now: at(60 * 24 * 9),
  roles: [
    { role_id: "coder", display_name: "开发" },
    { role_id: "design_director", display_name: "设计总监" },
    { role_id: "artist_3d", display_name: "3D 美术" },
    { role_id: "ui_designer", display_name: "界面设计" },
    { role_id: "reviewer", display_name: "代码审核" },
    { role_id: "release_ops", display_name: "发布" },
  ],
});
const sources = [
  { kind: "repo", ref: "repo:docs/design/art-style/README.md@c2f8e07d" },
  { kind: "card_entry", ref: "C-2#12" },
];
memory.edit({
  key: "art/overall",
  kind: "rule",
  owner_confirm: true,
  title: "整体美术风格",
  summary:
    "低饱和水彩质感，暖灰为底；地块边缘柔和过渡，崖壁只取断面；验收先看整体风格再看细节。",
  body: "## 风格\n\n- 低饱和水彩质感，暖灰为底色\n- 地块边缘柔和过渡，不画硬描边\n- 崖壁只取断面，排除水面\n\n## 验收\n\n先看整体风格，再按色值核对色板。",
  load: "pinned",
  applies_to: {
    roles: ["design_director", "artist_3d", "ui_designer"],
    tags: ["art", "ui"],
  },
  sources,
});
const ref1 = await seedAsset(memory, "art/overall", "ref1-overall.png");
const ref2 = await seedAsset(memory, "art/overall", "ref2-parcel.png");
const ref3 = await seedAsset(memory, "art/overall", "ref3-old-cliff.png");
memory.at(at(60 * 24 * 6));
memory.edit({
  key: "art/overall",
  assets: [
    { asset_id: ref1, caption: "整体氛围参考", polarity: "positive" },
    { asset_id: ref2, caption: "地块边缘柔和过渡", polarity: "positive" },
    { asset_id: ref3, caption: "旧崖壁画法，不要再用", polarity: "negative" },
  ],
  reason: "补参考图",
  sources,
});
memory.edit({
  key: "art/palette",
  kind: "rule",
  title: "色板",
  summary: "主色 #6f8f72，辅色 #e9e2d0；按色值验收，偏差不超过 2。",
  body: "主色 #6f8f72\n辅色 #e9e2d0\n强调 #c46a4a",
  load: "on_match",
  applies_to: { tags: ["art", "ui"] },
  sources: [{ kind: "card_entry", ref: "C-3#4" }],
});
memory.edit({
  key: "art/cliff",
  kind: "reference",
  title: "崖壁",
  summary: "崖壁只取断面，排除水面。",
  body: "断面用三层色阶，水面不进崖壁贴图。",
  load: "on_match",
  applies_to: { capabilities: ["art"] },
  sources: [{ kind: "card_entry", ref: "C-4#2" }],
  review_after: "2025-12-20",
});
memory.edit({
  key: "release/version",
  kind: "rule",
  owner_confirm: true,
  title: "版本号",
  summary:
    "versionName 取 0.4.x 最后发过的号 +1，升 0.5 由所有者定；versionCode 为 YYYYMMDDNN。",
  body: "versionName：0.4.x 最后正式发过的号 +1。\nversionCode：YYYYMMDDNN。",
  load: "on_match",
  applies_to: { capabilities: ["release"], roles: ["release_ops"] },
  sources: [{ kind: "decision", ref: "Q-3" }],
});
memory.edit({
  key: "release/ledger",
  kind: "fact",
  title: "发版台账",
  summary: "每次正式外发追加一行。",
  body: "0.4.7 2025-12-28 外发",
  load: "on_demand",
  sources: [{ kind: "quote", ref: "所有者 12-03" }],
});
memory.edit({
  key: "onboarding",
  kind: "reference",
  title: "旧的上手说明",
  summary: "已并入角色包。",
  body: "旧内容",
  load: "on_demand",
  sources: [{ kind: "quote", ref: "张良" }],
});
await memory.retire("onboarding", "已并入角色包");
// Five long pinned interface rules: with art/overall they overrun the
// launch budget of 界面设计 (the role preview marks the last one).
const UI_RULES = [
  [
    "ui/layout",
    "页面布局",
    "页面按卡片页骨架组合：页头、工具栏、正文表格；左组筛选，右组刷新和视图切换。",
  ],
  [
    "ui/type",
    "字号与行高",
    "正文 13/20，表头 12/16，标题 20/28；数字用等宽数字，编号用编号胶囊，不另写字号。",
  ],
  [
    "ui/color",
    "语义颜色",
    "所有语义颜色只在主题里定义；危险红只用于失败和风险，强调和成功用中性灰。",
  ],
  [
    "ui/empty",
    "空状态",
    "空状态只写最短的事实，例如“没有卡片”；不写解释性说明小字，说明放帮助页。",
  ],
  [
    "ui/narrow",
    "窄屏",
    "390 宽时表格改纵向记录，工具栏右组不换行，抽屉全宽；页面不出现横向滚动。",
  ],
] as const;
for (const [key, title, rule] of UI_RULES)
  memory.edit({
    key,
    kind: "rule",
    title,
    summary: rule.repeat(Math.ceil(290 / rule.length)).slice(0, 290),
    body: rule,
    load: "pinned",
    applies_to: { roles: ["ui_designer"] },
    sources: [{ kind: "card_entry", ref: "C-6#1" }],
  });
memory.at(at(60 * 26));
const coder = {
  kind: "agent",
  assignment_id: "A-12",
  role_id: "coder",
} as const;
memory.propose(coder, {
  key: "art/palette",
  summary:
    "主色 #6f8f72，辅色 #e9e2d0，强调 #c46a4a；按色值验收，偏差不超过 2。",
  body: "主色 #6f8f72\n辅色 #e9e2d0\n强调 #c46a4a（按钮与高亮）",
  sources: [{ kind: "card_entry", ref: "C-5#9" }],
  reason: "C-5 验收时补了强调色用途",
});
memory.propose(coder, {
  key: "art/cliff",
  summary: "崖壁只取断面。",
  sources: [{ kind: "card_entry", ref: "C-4#5" }],
  reason: "将被所有者修改覆盖",
});
memory.edit({
  key: "art/cliff",
  body: "断面用三层色阶，水面和沙滩都不进崖壁贴图。",
  sources: [{ kind: "card_entry", ref: "C-4#6" }],
});
memory.at(at(90));
const ref4 = await seedAsset(memory, "art/overall", "ref4-new-cliff.png");
// PM Office's edit of an owner_confirm entry waits for the owner.
memory.edit(
  {
    key: "art/overall",
    assets: [
      { asset_id: ref1, caption: "整体氛围参考", polarity: "positive" },
      { asset_id: ref2, caption: "地块边缘柔和过渡", polarity: "positive" },
      { asset_id: ref4, caption: "新崖壁断面画法", polarity: "positive" },
    ],
    sources: [{ kind: "card_entry", ref: "C-6#3" }],
    reason: "用新崖壁图替换旧反例",
  },
  { kind: "pm_office", assignment_id: "A-1", role_id: "pm" },
);
memory.calls.length = 0;

// The memory page talks to `/api/projects/p-1/memory…` and `/roles` with
// fetch; answer those from the stand-in, leave everything else alone.
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const real = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
    location.href,
  );
  const path = url.pathname;
  const prefix = "/api/projects/p-1/";
  if (!path.startsWith(prefix) || path.includes("/memory/assets/"))
    return real(input, init);
  const rest = path.slice(prefix.length);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  try {
    if (rest === "roles") return json({ roles: await memory.roles() });
    if (rest === "memory") return json(await memory.list());
    if (rest === "memory/proposals") return json(await memory.proposals());
    if (rest === "memory/events")
      return json(await memory.events(Number(url.searchParams.get("since"))));
    const decision = /^memory\/proposals\/([^/]+)\/decision$/u.exec(rest);
    if (decision?.[1])
      return json(await memory.decide(decision[1], body.verdict));
    const entry = /^memory\/entries\/([^/]+)(\/[a-z-]+)?$/u.exec(rest);
    if (entry?.[1]) {
      const key = decodeURIComponent(entry[1]);
      const action = entry[2] ?? "";
      if (action === "" && method === "GET")
        return json(await memory.detail(key));
      if (action === "") return json(await memory.save(key, body));
      if (action === "/retire")
        return json(await memory.retire(key, body.reason));
      if (action === "/restore") return json(await memory.restore(key));
      if (action === "/rollback")
        return json(await memory.rollback(key, body.target_revision_id));
      if (action === "/owner-confirm")
        return json(await memory.setOwnerConfirm(key, body.owner_confirm));
    }
    return json({ error: { code: "not_found", message: "not found" } }, 404);
  } catch (cause) {
    const error = cause as { status?: number; code?: string; message: string };
    return json(
      { error: { code: error.code, message: error.message } },
      error.status ?? 500,
    );
  }
};
// For the conflict scene: another owner tab saves after the form opened.
Object.assign(window, { c885Memory: memory });

const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards,
    counts: { total: 7, needs_me: 0, agent: 7 },
  }),
  card: async () => cardDetail({ card: cards[1], attachments: [] }),
  executionCapacity: async () => ({
    agents: [
      {
        machine_id: "fixture",
        label: "示例机器",
        running: 2,
        total_running: 4,
        limit: 6,
        max_limit: 8,
        queued: 1,
        merge_check_slots: 0,
      },
    ],
    merge_checks: [
      { machine_id: "fixture-ci", running: 1, limit: 3, queued: 0 },
    ],
    merge_config_invalid: false,
  }),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(<App client={client} />);
