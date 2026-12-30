import { EXPERIMENT_REVIEW_OPTIONS } from "@cardigan/domain";
import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type {
  CardDetail,
  CardListItem,
  DecisionView,
  NeedsDecision,
  NeedsPage,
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

// C-1112: an experiment version's review with its changes and
// recommendation, in the card's “下一步” and a Needs You row. Made-up
// project and content (C-287 conventions): Q-60 (C-60) changed 14 files, 3
// of them assets, and PM recommends 采纳：从主线重做 with a reason; Q-61
// (C-61) changed no code and the system recommends 不采纳，结束实验. No
// backend, no production data. Fixed clock.
const now = "2026-12-30T08:00:00.000Z";
Date.now = () => Date.parse(now);

const author = {
  employee: { id: "E-1", name: "示例开发", title: "开发工程师", avatar: null },
  author_role: "coder",
  author_display: "示例开发",
};
const base = {
  ...author,
  why: "等你验收",
  status: "open",
  blocking: true,
  decider: "human",
  waited_ms: 40 * 60_000,
  trigger: "completion_review",
  kind: "approve",
  category: "general",
  assignment_id: null,
  merge_confirmation: null,
  context: "",
  options: EXPERIMENT_REVIEW_OPTIONS,
};
const paths = [
  "game/levels/jungle/music.ts",
  "game/levels/jungle/scene.ts",
  "game/levels/jungle/night-lighting.ts",
  "game/audio/fade.ts",
  "game/audio/mixer.ts",
  "game/audio/index.ts",
  "game/levels/index.ts",
  "game/ui/pause-menu.tsx",
  "game/ui/settings.tsx",
  "game/config.json",
  "docs/levels.md",
  "assets/audio/jungle_dark_bgm.res",
  "assets/audio/jungle_dark_ambience.res",
  "assets/images/jungle_night_backdrop.png",
];
const files = paths.map((path) => ({
  path,
  status: path.endsWith("night-lighting.ts")
    ? ("added" as const)
    : ("modified" as const),
  ...(path.startsWith("assets/") ? { asset: true as const } : {}),
}));
const decisions = {
  "Q-60": {
    ...base,
    id: "Q-60",
    card_id: "C-60",
    question: "验收 C-60 的实验第 2 版（完成申请 D-62）",
    recommended: "adopt_redo",
    acceptance_criteria_snapshot: [
      "进出丛林关卡时配乐淡入淡出",
      "暂停菜单里能单独调配乐音量",
    ],
    plain_summary: {
      changed: "丛林关卡换成夜景配乐和环境音，进出关卡时淡入淡出。",
      impact: "试玩包里能听到新配乐；暂停菜单多一个配乐音量。",
      risk: "无",
    },
    experiment_review: {
      delivery_id: "D-61",
      changes: {
        code_changed: true,
        file_count: files.length,
        files,
        assets: files.filter((f) => f.asset),
      },
      recommendation: {
        option: "adopt_redo",
        reason: "配乐和环境音可以直接沿用，代码按主线结构重写",
        source: "pm",
        review_id: "V-61",
      },
    },
  },
  "Q-61": {
    ...base,
    id: "Q-61",
    card_id: "C-61",
    question: "验收 C-61 的实验第 1 版（完成申请 D-64）",
    recommended: "abandon",
    acceptance_criteria_snapshot: ["用主线代码打一个试玩安装包"],
    plain_summary: {
      changed: "用主线代码原样打了 0.4.4 试玩安装包。",
      impact: "安装包在附件里，可以直接外发。",
      risk: "无",
    },
    experiment_review: {
      delivery_id: "D-63",
      changes: { code_changed: false },
      recommendation: {
        option: "abandon",
        reason: "这一版相对起点没有代码改动，没有可采纳的代码",
        source: "system",
      },
    },
  },
} as const;
const cards = {
  "C-60": { title: "丛林关卡换夜景配乐（实验）", waits: "Q-60" },
  "C-61": { title: "打 0.4.4 试玩安装包（实验）", waits: "Q-61" },
} as const;
type CardKey = keyof typeof cards;
type DecisionKey = keyof typeof decisions;
const detailBase = cardDetail();
const detail = (id: CardKey): CardDetail => {
  const { title, waits } = cards[id];
  const q = decisions[waits];
  return {
    ...detailBase,
    card: {
      ...detailBase.card,
      id,
      title,
      status: "review",
      goal: q.plain_summary.changed,
      next_owners: [{ kind: "human", ref: "human" }],
      waiting_on: [
        { kind: "decision", ref: waits, label: `等你拍板 ${waits}` },
      ],
      risk_tags: [],
      related_cards: [],
      created_at: "2026-12-30T06:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: [q as unknown as DecisionView],
    human_actions: [],
    timeline: [
      timelineEntry({
        id: `${id}#1`,
        card_id: id,
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-30T06:00:00.000Z",
      }),
    ],
    counts: { ...detailBase.counts, timeline: 1 },
  } as CardDetail;
};
const needsDecision = (id: CardKey, waited: number): NeedsDecision => {
  const { title, waits } = cards[id];
  const q = decisions[waits as DecisionKey];
  return {
    ...(q as unknown as NeedsDecision),
    affected_cards: [id],
    related_cards: [{ id, title }],
    waited_ms: waited * 60_000,
  };
};
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  needsYou: async () =>
    ({
      decisions: [needsDecision("C-60", 40), needsDecision("C-61", 25)],
      human_actions: [],
      incidents: [],
      notices: [],
      notices_next_cursor: null,
    }) as unknown as NeedsPage,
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
      counts: { total: list.length, needs_me: list.length, agent: 0 },
    };
  },
  card: async (_p, id) => detail((id in cards ? id : "C-60") as CardKey),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
