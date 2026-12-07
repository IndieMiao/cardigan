import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type CardDetail,
  type CardListItem,
  type DecisionView,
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

// C-900: words and files with a decision answer or a human action, in Needs
// You and on the card's “下一步” panel. Synthetic: decision Q-71 on C-48,
// action H-61 (two quick results) on C-50 and H-62 (none) on C-49.
// `?answer=` picks how answering answers: `pending` never answers, `fail` is
// refused, anything else succeeds and the record leaves both reads.
// `?upload=pending` never finishes an upload, `fail` refuses the first one.
// No backend, no production data. Fixed clock.
const now = "2026-12-05T08:00:00.000Z";
Date.now = () => Date.parse(now);
const query = new URLSearchParams(location.search);
const answer = query.get("answer") ?? "ok";
const upload = query.get("upload") ?? "ok";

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
  { key: "ended", label: "会话已结束", text: "会话已结束，不需要清理。" },
];
const q71 = {
  ...author,
  id: "Q-71",
  card_id: "C-48",
  question: "入口放在侧栏顶部还是底部？",
  context: "设置入口目前在侧栏底部。",
  why: "等你拍板",
  status: "open",
  blocking: true,
  decider: "human",
  affected_cards: ["C-48"],
  related_cards: [{ id: "C-48", title: "设置入口位置" }],
  options: [
    { key: "bottom", description: "侧栏底部", impact: "与现有习惯一致" },
    { key: "top", description: "侧栏顶部", impact: "更显眼" },
  ],
  recommended: "bottom",
  waited_ms: 30 * 60_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  merge_confirmation: null,
  plain_summary: {
    changed: "设置入口换个位置",
    impact: "找设置更快",
    risk: "无",
  },
};
const h61 = {
  ...author,
  id: "H-61",
  card_id: "C-50",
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
const done = new Set<string>();
const needs = (): NeedsPage =>
  ({
    decisions: done.has("Q-71") ? [] : [q71],
    human_actions: [h61, h62].filter((a) => !done.has(a.id)),
    incidents: [],
    pm_held_merges: [],
    attention: [],
    later: [],
    notices: [],
    notices_next_cursor: null,
  }) as unknown as NeedsPage;

const cards = {
  "C-48": { title: "设置入口位置", waits: "Q-71" },
  "C-49": { title: "外部后台测试账号", waits: "H-62" },
  "C-50": { title: "外接会话上下文清理", waits: "H-61" },
} as const;
type CardKey = keyof typeof cards;
const base = cardDetail();
const detail = (id: CardKey): CardDetail => {
  const { title, waits } = cards[id];
  const open = !done.has(waits);
  const action = [h61, h62].find((a) => a.id === waits);
  return {
    ...base,
    card: {
      ...base.card,
      id,
      title,
      status: "in_progress",
      goal: `${title}：由所有者处理。`,
      next_owners: open
        ? [{ kind: "human", ref: "human" }]
        : [{ kind: "role", ref: "coder" }],
      waiting_on: open
        ? [
            {
              kind: action ? "human_action" : "decision",
              ref: waits,
              label: action ? `等你执行 ${waits}` : `等你拍板 ${waits}`,
            },
          ]
        : [],
      risk_tags: [],
      related_cards: [],
      created_at: "2026-12-05T06:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: action
      ? []
      : [
          {
            ...q71,
            status: open ? "open" : "resolved",
          } as unknown as DecisionView,
        ],
    human_actions: action
      ? [
          {
            id: action.id,
            card_id: id,
            instructions: action.instructions,
            why_human: action.why,
            expected_return: action.expected_return,
            status: open ? "open" : "done",
            ...(action.id === "H-61" ? { quick_results: quick } : {}),
          },
        ]
      : [],
    timeline: [
      timelineEntry({
        id: `${id}#1`,
        card_id: id,
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-05T06:00:00.000Z",
      }),
    ],
    counts: { ...base.counts, timeline: 1 },
  } as CardDetail;
};

const answered = (id: string) => {
  if (answer === "pending") return new Promise<void>(() => {});
  if (answer === "fail")
    return Promise.reject(
      new ApiError(409, "illegal_transition", `${id} 已被其他人处理`),
    );
  done.add(id);
  return Promise.resolve();
};
let uploads = 0;
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  needsYou: async () => needs(),
  cards: async (_p, filter) => {
    const list: CardListItem[] = (Object.keys(cards) as CardKey[]).map(
      (id) => ({ ...card, ...detail(id).card }),
    );
    return {
      project_id: "p-1",
      cards: list,
      server_filtered: true,
      lanes: {},
      filter,
      counts: { total: list.length, needs_me: 3 - done.size, agent: 0 },
    };
  },
  card: async (_p, id) => detail((id in cards ? id : "C-48") as CardKey),
  attachmentMaxBytes: () => 10 * 1024 * 1024,
  uploadAttachment: () => {
    uploads += 1;
    if (upload === "pending") return new Promise(() => {});
    if (upload === "fail" && uploads === 1)
      return Promise.reject(new ApiError(503, "unavailable", "服务正在更新"));
    return Promise.resolve({ id: `F-${uploads}` });
  },
  recordDecision: (_p, id) => answered(id),
  completeAction: (_p, id) => answered(id),
  completeActionOption: (_p, id) => answered(id),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
