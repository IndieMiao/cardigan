import type { CardDistillation, DistillationDraft } from "@cardigan/domain";
import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type {
  CardDetail,
  CardListItem,
  NeedsDecision,
  NeedsPage,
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

// C-959 synthetic data: the page-skeleton's seven work cards (one per status)
// plus C-80 (done; 提炼 #1 effective, #2 waiting for the owner) and C-81 (in
// review; 提炼 #1 returned to PM Office). Needs You: one blocking decision
// and C-80 #2's UI draft with one image. The memory detail the 修改文字 form
// reads is answered here; nothing else leaves the page. No server or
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
const at = "2025-12-31T22:00:00.000Z";
const draft: DistillationDraft = {
  kind: "ui",
  scope: "所有提交类弹窗（组合单、任务提交、兑换）",
  rule: "提交按钮固定在弹窗底部，内容区单独滚动；按钮文字写明提交的对象。",
  positive_examples: ["组合单：底部“提交组合单”，材料列表在上方滚动"],
  negative_examples: ["按钮随内容滚出可视区", "按钮只写“确定”"],
  source_cards: ["C-80" as never, "C-3" as never],
  affected_pages: ["背包页", "任务页"],
  memory: [
    {
      key: "ui/submit-dialog",
      revision: 1,
      entry_id: "MEM-12",
      title: "提交类弹窗样式",
    },
  ],
  doc: {
    path: "docs/design/submit-dialog.md",
    change: "新增“提交类弹窗”一节，附正反例截图。",
  },
  images: ["attachment-21" as never],
  entry_id: "C-80#6" as never,
  by: "assignment:A-9" as never,
  at,
  review_watermark: 0,
};
const distillations: Record<string, CardDistillation[]> = {
  "C-80": [
    {
      number: 1,
      status: "effective",
      request: "提炼成看板卡片的计数规则",
      requested_at: "2025-12-30T08:00:00.000Z",
      request_entry_id: "C-80#2",
      effective: {
        memory: [{ key: "ui/board-count", revision: 2, entry_id: "MEM-9" }],
        doc: {
          path: "docs/design/ui-guidelines.md",
          change: "看板计数",
          commit: "4f1c2a9b7d3e5f60718293a4b5c6d7e8f9012345",
        },
        entry_id: "C-80#4",
        at: "2025-12-30T12:00:00.000Z",
      },
      event_id: "0".repeat(26),
      updated_at: "2025-12-30T12:00:00.000Z",
    },
    {
      number: 2,
      status: "awaiting_owner",
      request: "提炼成全 app 的提交样式",
      requested_at: "2025-12-31T20:00:00.000Z",
      request_entry_id: "C-80#5",
      draft,
      design_check: {
        review_id: "V-31" as never,
        card_id: "C-82" as never,
        entry_id: "C-82#3" as never,
        at,
      },
      event_id: "1".repeat(26),
      updated_at: at,
    },
  ] as unknown as CardDistillation[],
  "C-81": [
    {
      number: 1,
      status: "requested",
      request: "",
      requested_at: "2025-12-31T20:00:00.000Z",
      request_entry_id: "C-81#2",
      returned: { note: "正例要写到页面和按钮文字", at },
      event_id: "2".repeat(26),
      updated_at: at,
    },
  ] as unknown as CardDistillation[],
};
const extra: CardListItem[] = [
  {
    ...card,
    id: "C-80",
    title: "组合单的提交弹窗",
    status: "done",
    template: "dev",
    template_version: 2,
    template_info: { id: "dev", title: "开发卡", version: 2, builtin: true },
    waiting_on: [],
    why: "已完成",
    priority: 2,
    attachment_count: 1,
    participants,
  },
  {
    ...card,
    id: "C-81",
    title: "任务提交的确认样式",
    status: "review",
    template: "dev",
    template_version: 2,
    template_info: { id: "dev", title: "开发卡", version: 2, builtin: true },
    waiting_on: [],
    why: "等待审核",
    priority: 1,
    attachment_count: 0,
    participants,
  },
];
const cards = [...work, ...extra];

const base = cardDetail();
const detail = (id: string): CardDetail => {
  const listed = cards.find((c) => c.id === id) ?? (work[1] as CardListItem);
  return {
    ...base,
    card: {
      ...base.card,
      ...listed,
      goal: "提交弹窗的按钮固定在底部，材料列表单独滚动。",
      acceptance_criteria: ["1440/390 截图", "按钮文字写明对象"],
      next_owners: [],
      risk_tags: [],
      related_cards: [],
      created_at: "2025-12-31T20:00:00.000Z",
      ...(distillations[listed.id]
        ? { distillations: distillations[listed.id] }
        : {}),
    },
    template: null,
    updated_at: NOW,
    merge_confirmations: [],
    mark_done: null,
    relations: { decisions: [], cards: [], pull_requests: [] },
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
      deliveries: base.deliveries.length,
      reviews: base.reviews.length,
      open_decisions: 0,
    },
  } as unknown as CardDetail;
};

// A synthetic image: two grey bars on a light panel.
const image = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#eeeeee"/><rect x="24" y="24" width="272" height="112" fill="#cccccc"/><rect x="24" y="152" width="272" height="28" fill="#888888"/></svg>',
)}`;
const decision = {
  id: "Q-7",
  question: "选择发布方式",
  context: "背景",
  why: "等待拍板",
  status: "open",
  blocking: true,
  decider: "human",
  card_id: "C-3",
  affected_cards: ["C-3"],
  options: [
    { key: "a", description: "灰度发布", impact: "先开放一半" },
    { key: "b", description: "直接发布", impact: "全部生效" },
  ],
  recommended: "a",
  waited_ms: 7_200_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  related_cards: [{ id: "C-3", title: "示例任务 3" }],
  merge_confirmation: null,
} as unknown as NeedsDecision;
const needs: NeedsPage = {
  decisions: [decision],
  human_actions: [],
  incidents: [],
  distillation_confirmations: [
    {
      card_id: "C-80",
      card_title: "组合单的提交弹窗",
      number: 2,
      request: "提炼成全 app 的提交样式",
      draft,
      design_check: {
        review_id: "V-31" as never,
        card_id: "C-82" as never,
        entry_id: "C-82#3" as never,
        at,
      },
      updated_at: at,
      image_attachments: [
        attachment({
          id: "attachment-21",
          original_filename: "submit-dialog-1440.png",
          mime: "image/png",
          uploaded_at: at,
          basis: null,
          author_display: "示例 PM",
          download_path: image,
          thumbnail_path: image,
          preview_path: image,
        }),
      ],
    },
  ],
};

// The 修改文字 form reads the proposal through the memory API.
const memoryDetail = {
  entry: {
    id: "MEM-12",
    project_id: "p-1",
    scope: "project",
    scope_ref: "p-1",
    key: "ui/submit-dialog",
    kind: "rule",
    owner_confirm: true,
    status: "pending",
    retired_reason: null,
    current_revision_id: null,
    created_at: at,
    updated_at: at,
  },
  current: null,
  revisions: [
    {
      id: "MR-1",
      entry_id: "MEM-12",
      number: 1,
      status: "proposed",
      change: "update",
      edited_from: null,
      base_revision_id: null,
      review_stage: "owner",
      reason: "所有者要求提炼",
      author: { kind: "assignment", assignment_id: "A-9", role_id: "pm" },
      created_at: at,
      decided_at: null,
      decided_by: null,
      decision_note: null,
      rolled_back_from: null,
      owner_summary: null,
      title: "提交类弹窗样式",
      summary: "提交按钮固定在底部，内容区单独滚动。",
      body: "适用范围：所有提交类弹窗。\n规则：提交按钮固定在弹窗底部，按钮文字写明提交的对象。",
      assets: [],
      applies_to: { roles: [], capabilities: [], tags: ["ui"], paths: [] },
      load: "on_match",
      sources: [{ kind: "card_entry", ref: "C-80#6" }],
      review_after: null,
    },
  ],
  assets: [],
};
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : (input as Request).url;
  if (url.includes("/memory/entries/"))
    return new Response(JSON.stringify(memoryDetail), {
      headers: { "content-type": "application/json" },
    });
  return realFetch(input, init);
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
  needsYou: async () => needs,
  preferences: async () => ({
    auto_merge_after_minutes: null,
    merge_gate_enabled: false,
    board_collapsed_lanes: {},
    human_card_templates: ["story", "ui"],
  }),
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
