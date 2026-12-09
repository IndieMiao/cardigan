import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardListItem } from "../src/api.js";
import { card, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-937 synthetic data: the page-skeleton's seven cards (one per status) plus
// four story cards: 3 unanswered questions and a 待拍板 wait; 1 unanswered
// question; every question answered (no open_questions); no checklist. No
// server or database.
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
const story = (
  n: number,
  status: CardListItem["status"],
  title: string,
  finished: number,
  total: number,
  extra: Partial<CardListItem> = {},
): CardListItem => ({
  ...card,
  id: `C-${n}`,
  title,
  status,
  template: "story",
  template_version: 1,
  template_info: { id: "story", title: "需求卡", version: 1, builtin: true },
  waiting_on: [],
  why: "等待子卡完成",
  priority: 1,
  attachment_count: 0,
  progress: { completed: 0, total: 1 },
  story_progress: { finished, total },
  participants: [],
  ...extra,
});
const cards = [
  ...work,
  story(8, "in_progress", "需求卡片的优化", 1, 3, {
    open_questions: 3,
    waiting_on: [{ kind: "decision", ref: "Q-1", label: "选择发布窗口" }],
  }),
  story(9, "todo", "示例需求：一题待回答", 0, 0, { open_questions: 1 }),
  story(10, "in_progress", "示例需求：问题都已回答", 0, 2),
  story(11, "todo", "示例需求：没有问题清单", 0, 0),
];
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
  preferences: async () => ({ board_collapsed_lanes: {} }),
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
