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

// C-917: two questions of one card for the owner, as on SEN-C-515 (synthetic
// C-515 with Q-834 design acceptance by 王熙凤 and Q-835 lock the screens and
// player rules by 林黛玉). Answering one (any option, “其他” included) leaves
// the other marked “可能过时”. `?answer=pending` never answers, `fail` is
// refused as already answered; `?done=Q-834` starts after that answer. No backend, no production data. Fixed clock.
const now = "2026-12-08T05:20:00.000Z";
Date.now = () => Date.parse(now);
const query = new URLSearchParams(location.search);
const answer = query.get("answer") ?? "ok";

const pm = {
  author: "assignment:A-6",
  employee: {
    id: "E-6",
    name: "王熙凤",
    title: "项目经理",
    avatar: null,
    role_id: "pm",
  },
  author_role: "pm",
  author_display: "王熙凤",
};
const design = {
  author: "assignment:A-9",
  employee: {
    id: "E-9",
    name: "林黛玉",
    title: "设计总监",
    avatar: null,
    role_id: "design_director",
  },
  author_role: "design_director",
  author_display: "林黛玉",
};
const common = {
  card_id: "C-515",
  status: "open",
  blocking: false,
  decider: "human",
  affected_cards: ["C-515"],
  related_cards: [{ id: "C-515", title: "关卡界面与玩家规则" }],
  trigger: null,
  category: "feature_detail",
  assignment_id: null,
  merge_confirmation: null,
};
const q834 = {
  ...common,
  ...pm,
  id: "Q-834",
  question: "请你确认：关卡界面设计验收通过",
  context: "设计稿第 3 版已交付，见附件。",
  why: "等你拍板",
  options: [
    { key: "pass", description: "通过", impact: "进入实现" },
    { key: "revise", description: "再改一版", impact: "设计返工一天" },
  ],
  recommended: "pass",
  waited_ms: 7 * 60_000,
  plain_summary: {
    changed: "关卡界面按第 3 版设计稿实现",
    impact: "通过后开始写界面",
    risk: "无",
  },
};
const q835 = {
  ...common,
  ...design,
  id: "Q-835",
  question: "请你确认：锁定关卡界面和玩家规则",
  context: "锁定后按当前设计稿和规则文档实现，改动另开卡。",
  why: "等你拍板",
  options: [
    { key: "lock", description: "锁定", impact: "按稿实现，不再改" },
    { key: "wait", description: "暂不锁定", impact: "等设计再定" },
  ],
  recommended: "lock",
  waited_ms: 11 * 60_000,
  plain_summary: {
    changed: "关卡界面和玩家规则定稿",
    impact: "之后的改动另开卡",
    risk: "无",
  },
};
// `?done=Q-834` opens with that question already answered.
const done = new Set<string>(query.getAll("done"));
// C-920: `?extra` adds Q-836, raised after the answer (never outdated).
const q836 = {
  ...q834,
  id: "Q-836",
  question: "请你确认：关卡难度按第 3 版",
  waited_ms: 2 * 60_000,
  plain_summary: {
    changed: "关卡难度按第 3 版设计稿",
    impact: "难度曲线定稿",
    risk: "无",
  },
};
const all = query.has("extra") ? [q834, q835, q836] : [q834, q835];
const pending = () => all.filter((q) => !done.has(q.id));
const stale = (id: string) =>
  done.size > 0 && !done.has(id) && id !== "Q-836"
    ? { decision_id: [...done][0] as string, at: now }
    : null;
const view = (q: typeof q834) => ({
  ...q,
  possibly_stale: stale(q.id),
  same_card_pending: pending()
    .filter((o) => o.id !== q.id)
    .map((o) => ({
      id: o.id,
      question: o.question,
      possibly_stale: stale(o.id),
      ...pick(o),
    })),
});
const pick = (q: typeof q834) => ({
  author: q.author,
  employee: q.employee,
  author_role: q.author_role,
  author_display: q.author_display,
});
const needs = (): NeedsPage =>
  ({
    decisions: pending().map(view),
    human_actions: [],
    incidents: [],
    pm_held_merges: [],
    attention: [],
    later: [],
    notices: [],
    notices_next_cursor: null,
  }) as unknown as NeedsPage;

const base = cardDetail();
const detail = (): CardDetail => {
  const open = pending();
  return {
    ...base,
    card: {
      ...base.card,
      id: "C-515",
      title: "关卡界面与玩家规则",
      status: "in_progress",
      goal: "关卡界面与玩家规则：由所有者拍板。",
      next_owners: open.length
        ? [{ kind: "human", ref: "human" }]
        : [{ kind: "role", ref: "frontend_engineer" }],
      waiting_on: [],
      risk_tags: [],
      related_cards: [],
      created_at: "2026-12-08T05:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: all.map(
      (q) =>
        ({
          ...q,
          status: done.has(q.id) ? "resolved" : "open",
          possibly_stale: stale(q.id),
        }) as unknown as DecisionView,
    ),
    human_actions: [],
    timeline: [
      timelineEntry({
        id: "C-515#1",
        card_id: "C-515",
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-08T05:00:00.000Z",
      }),
    ],
    counts: { ...base.counts, timeline: 1 },
  } as CardDetail;
};

const answered = (id: string) => {
  if (answer === "pending") return new Promise<void>(() => {});
  if (answer === "fail")
    return Promise.reject(
      new ApiError(409, "illegal_transition", "Cannot apply resolve"),
    );
  done.add(id);
  return Promise.resolve();
};
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  needsYou: async () => needs(),
  cards: async (_p, filter) => {
    const list: CardListItem[] = [{ ...card, ...detail().card }];
    return {
      project_id: "p-1",
      cards: list,
      server_filtered: true,
      lanes: {},
      filter,
      counts: { total: 1, needs_me: pending().length, agent: 0 },
    };
  },
  card: async () => detail(),
  recordDecision: (_p, id) => answered(id),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
