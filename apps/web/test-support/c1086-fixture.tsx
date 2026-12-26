import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type {
  CardDetail,
  CardListItem,
  CardOutcomeView,
  TemplateView,
} from "../src/api.js";
import { inExperimentFilter } from "../src/components/CardOutcome.js";
import {
  card,
  cardDetail,
  fakeClient,
  NOW,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1086 synthetic data: KES-C-106's experiment as four versions (C-107 →
// C-111 → C-112 → C-113, the first three replaced, the latest undecided),
// an adopted experiment C-120 (adopted by story C-121), a given-up one C-122,
// a running one C-123 and two development cards, C-124 merged and C-125 in
// review. The `experiment` filter is answered like the server. No server or
// database. Fixed clock.
Date.now = () => new Date(NOW).getTime();
const participants = [
  {
    employee: {
      id: "E-1",
      name: "示例开发",
      title: "开发工程师",
      avatar: null,
    },
    author: "assignment:A-1",
    author_role: "coder",
    author_display: "示例开发",
  },
];
const experimentInfo = {
  id: "experiment",
  title: "实验",
  version: 1,
  builtin: true,
};
const devInfo = { id: "dev", title: "开发卡", version: 2, builtin: true };
const storyInfo = { id: "story", title: "需求卡", version: 1, builtin: true };
const item = (
  id: string,
  title: string,
  status: CardListItem["status"],
  outcome?: CardOutcomeView,
  extra: Partial<CardListItem> = {},
): CardListItem => ({
  ...card,
  id,
  title,
  status,
  template: "experiment",
  template_version: 1,
  template_info: experimentInfo,
  waiting_on: [],
  next_owners: [],
  why: status === "done" ? "已完成" : "实验进行中",
  priority: 2,
  attachment_count: status === "done" ? 1 : 0,
  progress:
    status === "done" ? { completed: 2, total: 2 } : { completed: 0, total: 2 },
  participants,
  ...(outcome ? { outcome } : {}),
  ...extra,
});
const replaced = (id: string, by: string, title: string) =>
  item(
    id,
    title,
    "done",
    { kind: "experiment_superseded", card_id: by },
    { resolution: "superseded", superseded_by: by },
  );
const cards: CardListItem[] = [
  replaced("C-107", "C-111", "KES-C-106 实验 v1：直接改写渲染层"),
  replaced("C-111", "C-112", "KES-C-106 实验 v2：改用离屏缓存"),
  replaced("C-112", "C-113", "KES-C-106 实验 v3：缓存按图层切分"),
  item("C-113", "KES-C-106 实验 v4：图层缓存加脏区合并", "done", {
    kind: "experiment_pending",
  }),
  item(
    "C-120",
    "用 WASM 解析补丁的可行性",
    "done",
    { kind: "experiment_adopted", card_id: "C-121" },
    { adoption: { card_id: "C-121", mode: "redo" } },
  ),
  item(
    "C-122",
    "增量索引原型",
    "done",
    { kind: "experiment_abandoned" },
    { abandoned: { by: "human:M-1", at: "2026-12-27T00:00:00.000Z" } },
  ),
  item("C-123", "图片懒加载实验", "in_progress"),
  item(
    "C-124",
    "卡片页工具栏对齐",
    "done",
    { kind: "merged" },
    { template: "dev", template_version: 2, template_info: devInfo },
  ),
  item("C-125", "导出时间线为 Markdown", "review", undefined, {
    template: "dev",
    template_version: 2,
    template_info: devInfo,
    why: "等待代码审核",
  }),
  item("C-121", "采纳实验 C-120：用 WASM 解析补丁", "todo", undefined, {
    template: "story",
    template_info: storyInfo,
    adopts: "C-120",
    why: "等待拆解",
  }),
];

const template = (
  id: string,
  title: string,
  extra: Partial<TemplateView> = {},
): TemplateView => ({
  id,
  title,
  description: "",
  version: 1,
  builtin: true,
  status: "active",
  requires_repo: true,
  merge: "none",
  require_acceptance_criteria: false,
  primary_work_item_key: "experiment",
  work_items: [],
  completion: { mode: "review", reviewer: "system" },
  ...extra,
});
const experimentTemplate = template("experiment", "实验");
const story = template("story", "需求卡", {
  story: true,
  requires_repo: false,
  primary_work_item_key: null,
  completion: { mode: "human_mark_done" },
});

const base = cardDetail();
const detail = (id: string): CardDetail => {
  const listed = cards.find((c) => c.id === id) ?? (cards[3] as CardListItem);
  const done = listed.status === "done";
  return {
    ...base,
    card: {
      ...base.card,
      ...listed,
      goal: "试一版图层缓存，量一量滚动帧率。",
      acceptance_criteria: ["给出可复现的对比数据"],
      next_owners: [],
      risk_tags: [],
      related_cards: [
        ...(listed.superseded_by ? [listed.superseded_by] : []),
        ...(listed.adoption ? [listed.adoption.card_id] : []),
      ],
      created_at: "2025-12-31T20:00:00.000Z",
    },
    template: listed.template === "experiment" ? experimentTemplate : null,
    updated_at: NOW,
    merge_confirmations: [],
    mark_done: null,
    work_items: [
      {
        ...base.work_items[0],
        id: "W-1",
        card_id: listed.id,
        title: "实验",
        role_id: "coder",
        kind: "produce",
        status: done ? "accepted" : "in_progress",
        template_key: "experiment",
        completion_criteria: ["交实验报告"],
      },
      {
        ...base.work_items[0],
        id: "W-2",
        card_id: listed.id,
        title: "PM 验收",
        role_id: "pm",
        kind: "verify",
        status: done ? "passed" : "todo",
        completion_criteria: ["结论可信"],
      },
    ],
    deliveries: [],
    reviews: [],
    review_matrix: [],
    attachments: [],
    timeline: [
      timelineEntry({
        id: `${listed.id}#1`,
        card_id: listed.id,
        type: "system",
        body: "卡片已创建",
        created_at: "2025-12-31T20:00:00.000Z",
      }),
    ],
    counts: { timeline: 1, deliveries: 0, reviews: 0, open_decisions: 0 },
  } as CardDetail;
};

const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  cards: async (_project, filter, options = {}) => {
    const shown = cards.filter((c) =>
      inExperimentFilter(c, options.experiment ?? ""),
    );
    return {
      project_id: "p-1",
      filter,
      cards: shown,
      counts: { total: cards.length, needs_me: 0, agent: 0 },
    };
  },
  card: async (_project, id) => detail(id),
  setExperimentAbandoned: async () => undefined,
  preferences: async () => ({
    board_collapsed_lanes: {},
    human_card_templates: ["story"],
  }),
  templates: async () => ({ templates: [story, experimentTemplate] }),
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
