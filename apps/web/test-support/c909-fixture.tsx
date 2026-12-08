import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardListItem } from "../src/api.js";
import { card, cardDetail, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-909 synthetic data (from C-879's): the page-skeleton's seven cards (one
// per status), two story cards (C-8 进行中 1/4, C-9 待开始 0/0) and C-8's
// four children: C-12 done, C-13 in progress, C-14 todo, C-15 review, with
// dependencies C-12 → C-13 → C-14 and C-13 → C-15. No server or database;
// `parent` is applied by the page's own filter.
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
});
const ref = (n: number, status: string) => ({
  id: `C-${n}`,
  title: `C-${n}`,
  status,
  satisfied: status === "done",
});
const STATUS: Record<number, CardListItem["status"]> = {
  12: "done",
  13: "in_progress",
  14: "todo",
  15: "review",
};
const child = (
  n: number,
  title: string,
  before: number[],
  after: number[],
): CardListItem => ({
  ...(work[1] as CardListItem),
  id: `C-${n}`,
  title,
  status: STATUS[n] as CardListItem["status"],
  parent_card_id: "C-8",
  attachment_count: 0,
  dependency: {
    predecessors: before.map((p) => ref(p, STATUS[p] as string)),
    successors: after.map((s) => ref(s, STATUS[s] as string)),
    waiting_on: [],
    critical_path_length: 0,
  },
});
const cards = [
  ...work,
  child(12, "需求卡的子卡：服务端筛选", [], [13]),
  child(13, "需求卡的子卡：看板入口", [12], [14, 15]),
  child(14, "需求卡的子卡：详情页入口", [13], []),
  child(15, "需求卡的子卡：列表入口", [13], []),
  story(8, "in_progress", "需求卡片的优化", 1, 4),
  story(9, "todo", "示例需求：尚未拆解", 0, 0),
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
  card: async (_project, id) => {
    const row = cards.find((c) => c.id === id) ?? card;
    const kids = cards.filter((c) => c.parent_card_id === id);
    return cardDetail({
      card: {
        ...card,
        ...row,
        goal: "在需求卡上加快捷筛选，只显示这张需求卡和它的子卡。",
        acceptance_criteria: [],
        ...(row.story_progress
          ? {
              story: { discussion_rounds: 1, question_groups: [] },
              story_progress: {
                children: kids.map((k) => ({
                  id: k.id,
                  title: k.title,
                  status: k.status,
                })),
                counts: {
                  backlog: 0,
                  todo: kids.filter((k) => k.status === "todo").length,
                  in_progress: kids.filter((k) => k.status === "in_progress")
                    .length,
                  review: 0,
                  awaiting_merge: 0,
                  done: kids.filter((k) => k.status === "done").length,
                  cancelled: 0,
                },
                finished: row.story_progress.finished,
                total: row.story_progress.total,
              },
            }
          : {}),
      },
      work_items: [],
      deliveries: [],
      review_matrix: [],
      attachments: [],
    });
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
