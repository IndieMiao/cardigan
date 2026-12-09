import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardDetail, CardListItem, TemplateView } from "../src/api.js";
import {
  attachment,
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

// C-947 synthetic data: the page-skeleton's seven work cards (one per status)
// plus two builtin experiment cards, C-60 done (accepted report V-2 with the
// system patch attachment-7) and C-61 in progress. Details for C-60 and C-61;
// the story template for the 新建需求 dialog. No server or database. Fixed
// clock.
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
const statuses = [
  "todo",
  "in_progress",
  "review",
  "awaiting_merge",
  "backlog",
  "cancelled",
  "done",
] as const;
const work = statuses.map(
  (status, i): CardListItem => ({
    ...card,
    id: `C-${i + 1}`,
    title:
      i === 1 ? "核对卡片页工具栏、长标题与下一步负责人" : `示例任务 ${i + 1}`,
    status,
    template: "dev",
    template_version: 2,
    template_info: { id: "dev", title: "开发卡", version: 2, builtin: true },
    waiting_on: [],
    why: "等待下一步处理",
    priority: i % 5,
    attachment_count: i,
    participants,
  }),
);
const experimentInfo = {
  id: "experiment",
  title: "实验",
  version: 1,
  builtin: true,
};
const experiments: CardListItem[] = [
  {
    ...card,
    id: "C-60",
    title: "用 WASM 解析补丁的可行性",
    status: "done",
    template: "experiment",
    template_version: 1,
    template_info: experimentInfo,
    waiting_on: [],
    why: "已完成",
    priority: 2,
    attachment_count: 1,
    progress: { completed: 2, total: 2 },
    participants,
  },
  {
    ...card,
    id: "C-61",
    title: "增量索引原型",
    status: "in_progress",
    template: "experiment",
    template_version: 1,
    template_info: experimentInfo,
    waiting_on: [],
    why: "实验进行中",
    priority: 1,
    attachment_count: 0,
    progress: { completed: 0, total: 2 },
    participants,
  },
];
const cards = [...work, ...experiments];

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
  const listed = cards.find((c) => c.id === id) ?? experiments[0];
  const done = listed.status === "done";
  return {
    ...base,
    card: {
      ...base.card,
      ...listed,
      goal: "验证用 WASM 解析补丁能否替代现有解析器。",
      acceptance_criteria: ["给出可复现的对比数据"],
      next_owners: [],
      risk_tags: [],
      related_cards: [],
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
    deliveries: done
      ? [
          {
            id: "V-2",
            work_item_id: "W-1",
            kind: "doc",
            summary: "WASM 解析快 3 倍，内存多 12%，可以采用",
            subject: { kind: "doc_version", value: "2" },
            status: "accepted",
          },
        ]
      : [],
    reviews: [],
    review_matrix: [],
    attachments: done
      ? [
          attachment({
            id: "attachment-7",
            original_filename: "C-60-W-1-0123456789ab.patch",
            mime: "text/x-diff",
            uploaded_by: "system",
            kind: "evidence",
            attach_to: { kind: "delivery", id: "V-2" },
          }),
        ]
      : [],
    timeline: [
      timelineEntry({
        id: `${listed.id}#1`,
        card_id: listed.id,
        type: "system",
        body: "卡片已创建",
        created_at: "2025-12-31T20:00:00.000Z",
      }),
    ],
    counts: {
      timeline: 1,
      deliveries: done ? 1 : 0,
      reviews: 0,
      open_decisions: 0,
    },
  } as CardDetail;
};

const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards,
    counts: { total: cards.length, needs_me: 0, agent: cards.length },
  }),
  card: async (_project, id) => detail(id),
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
