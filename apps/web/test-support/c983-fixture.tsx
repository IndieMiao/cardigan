import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { CardListItem, FavoriteCard } from "../src/api.js";
import { card, cardDetail, fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-983 evidence only: the page-skeleton fixture's seven synthetic cards (one
// per status) with an in-memory favorites store. C-2, C-4 and C-7 start
// favorited (C-7 most recently); saving C-5 always fails. `?empty` starts
// with no favorites. No backend, database or production data.
Date.now = () => new Date(NOW).getTime();
const templates = [
  ["dev", "开发卡", 2],
  ["dev", "开发卡", 2],
  ["ui", "界面卡", 1],
  ["story", "需求卡", 1],
  ["general", "通用任务", 1],
  ["design", "设计稿", 1],
  ["dev", "开发卡", 2],
] as const;
const cards: CardListItem[] = (
  [
    "todo",
    "in_progress",
    "review",
    "awaiting_merge",
    "backlog",
    "cancelled",
    "done",
  ] as const
).map((status, i) => ({
  ...card,
  id: `C-${i + 1}`,
  title:
    i === 1 ? "核对卡片页工具栏、长标题与下一步负责人" : `示例任务 ${i + 1}`,
  status,
  template: templates[i]?.[0] ?? "dev",
  template_version: templates[i]?.[2] ?? 2,
  template_info: {
    id: templates[i]?.[0] ?? "dev",
    title: templates[i]?.[1] ?? "开发卡",
    version: templates[i]?.[2] ?? 2,
    builtin: true,
  },
  waiting_on: [],
  why: "等待下一步处理",
  priority: i % 5,
  attachment_count: i,
  participants: [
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
  ],
}));
const minutesAgo = (m: number) =>
  new Date(Date.parse(NOW) - m * 60_000).toISOString();
// card id → favorited_at; Map order is irrelevant, the list sorts by time.
const favorites = new Map<string, string>(
  new URLSearchParams(location.search).has("empty")
    ? []
    : [
        ["C-2", minutesAgo(90)],
        ["C-4", minutesAgo(60)],
        ["C-7", minutesAgo(5)],
      ],
);
const writes: { card: string; favorited: boolean }[] = [];
Object.assign(window, { __c983: { writes } });
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  cards: async (_project, filter) => ({
    project_id: "p-1",
    filter,
    cards: cards.map((c) => ({ ...c, favorited: favorites.has(c.id) })),
    counts: { total: 7, needs_me: 0, agent: 7 },
  }),
  card: async (_project, cardId) => {
    const c = cards.find((x) => x.id === cardId) ?? cards[1];
    return cardDetail({
      card: { ...card, ...c, template: "dev", template_version: 2 } as never,
      template: {
        id: "dev",
        title: "开发卡",
        version: 2,
        description: "",
        builtin: true,
        status: "active",
        requires_repo: true,
        merge: "confirm",
        require_acceptance_criteria: true,
        work_items: [],
        primary_work_item_key: "development",
        completion: { mode: "review", reviewer: "reviewer" },
      },
      attachments: [],
      favorited: favorites.has(c?.id ?? ""),
    });
  },
  favoriteCards: async (project_id) => ({
    project_id,
    cards: [...favorites]
      .sort((a, b) => b[1].localeCompare(a[1]))
      .flatMap(([id, favorited_at]): FavoriteCard[] => {
        const c = cards.find((x) => x.id === id);
        return c
          ? [
              {
                id,
                title: c.title,
                status: c.status,
                priority: c.priority ?? null,
                updated_at: c.updated_at,
                favorited_at,
              },
            ]
          : [];
      }),
  }),
  setCardFavorite: async (project_id, card_id, favorited) => {
    writes.push({ card: card_id, favorited });
    await new Promise((r) => setTimeout(r, 150));
    if (card_id === "C-5") throw new Error("服务暂不可用");
    if (favorited && !favorites.has(card_id))
      favorites.set(card_id, new Date(Date.now()).toISOString());
    if (!favorited) favorites.delete(card_id);
    return {
      project_id,
      card_id,
      favorited,
      favorited_at: favorites.get(card_id) ?? null,
    };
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
