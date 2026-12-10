import type { DesignOutcome } from "@cardigan/domain";
import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type CardDetail,
  type CardListItem,
  type TemplateView,
} from "../src/api.js";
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

// C-955 synthetic data: the page-skeleton's seven work cards (one per status)
// plus three builtin design cards: C-70 done, scheme A chosen (code change),
// no implementation card yet (未定); C-71 done, decided (implementation card
// C-2, a memory entry); C-72 in review, nothing chosen. Details for each; the
// story and ui templates for the 新建卡片 dialog. `?fail=1` makes writing the
// follow-up fail. No server or database. Fixed clock.
Date.now = () => new Date(NOW).getTime();
const fail = new URLSearchParams(location.search).get("fail") === "1";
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
const designInfo = { id: "design", title: "设计稿", version: 1, builtin: true };
const at = "2025-12-31T22:00:00.000Z";
const conclusion = {
  option: "A",
  description: "筛选改成下拉菜单，清除放进菜单首行",
  requires_implementation: true,
  decision_id: "Q-5" as never,
  at,
};
const outcomes: Record<string, DesignOutcome | undefined> = {
  "C-70": {
    followups: [],
    conclusion,
    undecided: {
      reason: "needs_implementation_card",
      decision_id: "Q-5" as never,
      at,
    },
    updated_by: "human",
    updated_at: at,
  },
  "C-71": {
    followups: [
      { kind: "implementation_card", card_id: "C-2" as never },
      { kind: "memory", ref: "art/locked-components" },
    ],
    conclusion,
    updated_by: "human",
    updated_at: at,
  },
  "C-72": undefined,
};
const designs: CardListItem[] = [
  {
    ...card,
    id: "C-70",
    title: "卡片页筛选的交互方案",
    status: "done",
    template: "design",
    template_version: 1,
    template_info: designInfo,
    waiting_on: [],
    why: "已完成",
    priority: 2,
    attachment_count: 2,
    progress: { completed: 2, total: 2 },
    participants,
    design_undecided: true,
  },
  {
    ...card,
    id: "C-71",
    title: "看板列头的计数样式",
    status: "done",
    template: "design",
    template_version: 1,
    template_info: designInfo,
    waiting_on: [],
    why: "已完成",
    priority: 1,
    attachment_count: 1,
    progress: { completed: 2, total: 2 },
    participants,
  },
  {
    ...card,
    id: "C-72",
    title: "详情页附件区的排列",
    status: "review",
    template: "design",
    template_version: 1,
    template_info: designInfo,
    waiting_on: [],
    why: "等待验收",
    priority: 1,
    attachment_count: 0,
    progress: { completed: 1, total: 2 },
    participants,
  },
];
const cards = [...work, ...designs];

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
  requires_repo: false,
  merge: "none",
  require_acceptance_criteria: false,
  primary_work_item_key: "design",
  work_items: [],
  completion: { mode: "review", reviewer: "human" },
  ...extra,
});
const designTemplate = template("design", "设计稿");
const ui = template("ui", "界面卡", {
  requires_repo: true,
  requires_state_and_save: true,
  require_acceptance_criteria: true,
  primary_work_item_key: "development",
  completion: { mode: "review", reviewer: "system" },
});
const story = template("story", "需求卡", {
  story: true,
  primary_work_item_key: null,
  completion: { mode: "human_mark_done" },
});

const base = cardDetail();
const detail = (id: string): CardDetail => {
  const listed = cards.find((c) => c.id === id) ?? (designs[0] as CardListItem);
  const done = listed.status === "done";
  const isDesign = listed.template === "design";
  const outcome = outcomes[listed.id];
  const { design_undecided: _, ...row } = listed;
  return {
    ...base,
    card: {
      ...base.card,
      ...row,
      goal: "给卡片页筛选定一个交互方案：方案 A 下拉菜单，方案 B 保留按钮组。",
      acceptance_criteria: ["两个方案都有 1440/390 设计稿"],
      next_owners: [],
      risk_tags: [],
      related_cards: [],
      created_at: "2025-12-31T20:00:00.000Z",
      ...(isDesign
        ? {
            ...(outcome ? { design_outcome: outcome } : {}),
            design_followup: outcome?.undecided
              ? { status: "undecided", reason: outcome.undecided.reason }
              : outcome?.followups.length
                ? { status: "decided" }
                : { status: "undecided", reason: "missing" },
            state_and_save: {
              save_timing: "选中即保存",
              leave_behavior: "离开页面不拦截",
              failure_feedback: "全站提示一次，保留原值",
              consistency: "以服务端为准，刷新后一致",
            },
          }
        : {}),
    },
    template: isDesign ? designTemplate : null,
    updated_at: NOW,
    merge_confirmations: [],
    mark_done: null,
    relations: {
      decisions: [],
      cards:
        listed.id === "C-71"
          ? [
              {
                id: "C-2",
                title: work[1]?.title ?? "",
                status: "in_progress",
              },
            ]
          : [],
      pull_requests: [],
    },
    work_items: [
      {
        ...base.work_items[0],
        id: "W-1",
        card_id: listed.id,
        title: "设计稿",
        role_id: "ui_ux_designer",
        kind: "produce",
        status: done ? "accepted" : "delivered",
        template_key: "design",
        completion_criteria: ["交设计稿"],
      },
      {
        ...base.work_items[0],
        id: "W-2",
        card_id: listed.id,
        title: "设计总监审核",
        role_id: "design_director",
        kind: "verify",
        status: done ? "passed" : "todo",
        completion_criteria: ["方案完整"],
      },
    ],
    deliveries: [
      {
        id: "V-2",
        work_item_id: "W-1",
        kind: "design",
        summary: "两个方案的设计稿",
        subject: { kind: "doc_version", value: "2" },
        status: done ? "accepted" : "submitted",
        attachments: ["attachment-11", "attachment-12"],
      },
    ],
    reviews: [],
    review_matrix: [],
    attachments: [
      attachment({
        id: "attachment-11",
        original_filename: "filter-a-1440.png",
        mime: "image/png",
        kind: "evidence",
        attach_to: { kind: "timeline_entry", id: `${listed.id}#1` },
      }),
      attachment({
        id: "attachment-12",
        original_filename: "filter-a-390.png",
        mime: "image/png",
        kind: "evidence",
        attach_to: { kind: "timeline_entry", id: `${listed.id}#1` },
      }),
    ],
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
      deliveries: 1,
      reviews: 0,
      open_decisions: 0,
    },
  } as unknown as CardDetail;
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
    auto_merge_after_minutes: null,
    merge_gate_enabled: false,
    board_collapsed_lanes: {},
    human_card_templates: ["story", "ui"],
  }),
  templates: async () => ({ templates: [story, designTemplate, ui] }),
  createCard: async () => ({ id: "C-80", entry_id: "C-80#1" }),
  linkDesignImplementation: async () => {
    if (fail) throw new ApiError(503, "unavailable", "服务暂时不可用");
  },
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
