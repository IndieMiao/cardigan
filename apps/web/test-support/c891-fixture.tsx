import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type CardDetail,
  type CardListItem,
  type NeedsPage,
} from "../src/api.js";
import {
  card,
  cardDetail,
  fakeClient,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-891: quick result buttons on a human action, in Needs You (“待你执行”)
// and on the card's “下一步” panel. Synthetic: two owner actions — H-61 with
// two quick results, H-62 without — and card C-48 waiting on H-61. `?answer=`
// picks how completing with an option answers: `pending` never answers,
// `fail` is refused, anything else succeeds and the action leaves both
// reads. No backend, no production data. Fixed clock.
const now = "2026-12-05T08:00:00.000Z";
Date.now = () => Date.parse(now);
const answer = new URLSearchParams(location.search).get("answer") ?? "ok";

const author = {
  employee: { id: "E-1", name: "示例开发", title: "开发工程师", avatar: null },
  author_role: "coder",
  author_display: "示例开发",
};
const quick = [
  {
    key: "cleared",
    label: "已执行 /clear",
    text: "已在会话中执行 /clear，上下文已清空。",
  },
  {
    key: "ended",
    label: "会话已结束",
    text: "会话已结束，不需要清理。",
  },
];
const h61 = {
  ...author,
  id: "H-61",
  card_id: "C-48",
  why: "清理外接会话的上下文",
  instructions: "在外接会话里执行 `/clear`，清空已用满的上下文。",
  expected_return: "是否已执行 /clear",
  due: null,
  waited_ms: 25 * 60_000,
  blocked_work_items: [],
  executor: "owner" as const,
  handler: "owner" as const,
  quick_results: quick,
};
const h62 = {
  ...author,
  id: "H-62",
  card_id: "C-49",
  why: "在外部后台创建测试账号",
  instructions: "登录后台，创建只读测试账号。",
  expected_return: "账号已创建",
  due: null,
  waited_ms: 40 * 60_000,
  blocked_work_items: [],
  executor: "owner" as const,
  handler: "owner" as const,
};
let completed = false;
const needs = (): NeedsPage =>
  ({
    decisions: [],
    human_actions: completed ? [h62] : [h61, h62],
    incidents: [],
    pm_held_merges: [],
    attention: [],
    later: [],
    notices: [],
    notices_next_cursor: null,
  }) as unknown as NeedsPage;

const base = cardDetail();
const detail = (): CardDetail =>
  ({
    ...base,
    card: {
      ...base.card,
      id: "C-48",
      title: "外接会话上下文清理",
      status: "in_progress",
      goal: "外接会话上下文用满后，由所有者执行 /clear 清理。",
      next_owners: completed
        ? [{ kind: "role", ref: "coder" }]
        : [{ kind: "human", ref: "human" }],
      waiting_on: completed
        ? []
        : [{ kind: "human_action", ref: "H-61", label: "等你执行 H-61" }],
      risk_tags: [],
      related_cards: [],
      created_at: "2026-12-05T06:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: [],
    human_actions: [
      {
        id: "H-61",
        card_id: "C-48",
        instructions: h61.instructions,
        why_human: "需要在外接会话里操作",
        expected_return: h61.expected_return,
        status: completed ? "done" : "open",
        quick_results: quick,
      },
    ],
    timeline: [
      timelineEntry({
        id: "C-48#1",
        card_id: "C-48",
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-05T06:00:00.000Z",
      }),
    ],
    counts: { ...base.counts, timeline: 1 },
  }) as CardDetail;

const complete = () => {
  if (answer === "pending") return new Promise<void>(() => {});
  if (answer === "fail")
    return Promise.reject(
      new ApiError(409, "illegal_transition", "待办 H-61 已被关闭"),
    );
  completed = true;
  return Promise.resolve();
};
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  needsYou: async () => needs(),
  cards: async (_p, filter) => {
    const cards: CardListItem[] = [{ ...card, ...detail().card }];
    return {
      project_id: "p-1",
      cards,
      server_filtered: true,
      lanes: {},
      filter,
      counts: { total: 1, needs_me: completed ? 0 : 1, agent: 0 },
    };
  },
  card: async () => detail(),
  completeActionOption: () => complete(),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
