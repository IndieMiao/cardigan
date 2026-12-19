import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type AttachmentView,
  type CardDetail,
  type CardListItem,
  type DecisionView,
  type NeedsPage,
} from "../src/api.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1036: the card's “下一步” panel for a decision or a human action, before
// and after the minimal structure. Synthetic: approve decision Q-81 (C-60),
// choose decision Q-82 with a fresh suggestion (C-61), completion review
// Q-83 with three images, a file, acceptance criteria and a routing reason
// (C-62); human action H-84 with two quick results (C-63) and H-85 without
// (C-64). Images are served by c1036-capture.mjs. `?answer=fail` refuses
// every answer; anything else succeeds and the record leaves the reads. No
// backend, no production data. Fixed clock.
const now = "2026-12-19T08:00:00.000Z";
Date.now = () => Date.parse(now);
const query = new URLSearchParams(location.search);
const answer = query.get("answer") ?? "ok";

const image = (id: string, name: string): AttachmentView =>
  attachment({
    id,
    original_filename: name,
    download_path: `/__c1036img/${id}.svg`,
    thumbnail_path: `/__c1036img/${id}.svg`,
    preview_path: `/__c1036img/${id}.svg`,
    uploaded_at: now,
  });
const author = {
  employee: { id: "E-1", name: "示例开发", title: "开发工程师", avatar: null },
  author_role: "coder",
  author_display: "示例开发",
};
const base = {
  ...author,
  why: "等你拍板",
  status: "open",
  blocking: true,
  decider: "human",
  waited_ms: 30 * 60_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  merge_confirmation: null,
};
const decisions = {
  "Q-81": {
    ...base,
    id: "Q-81",
    card_id: "C-60",
    question: "请你确认：把 1.4 版安装包发布到测试渠道",
    context: "安装包来自 D-512，签名已核对。",
    options: [
      { key: "approve", description: "批准发布", impact: "测试成员今天可装" },
      { key: "reject", description: "暂不发布", impact: "等下一版" },
    ],
    recommended: "approve",
    plain_summary: {
      changed: "把 1.4 版安装包发到测试渠道",
      impact: "测试成员今天能装上新版",
      risk: "对外发布：只发给测试渠道",
    },
  },
  "Q-82": {
    ...base,
    id: "Q-82",
    card_id: "C-61",
    question: "请你确认：卡片页的筛选改成下拉菜单",
    context: "参考 C-816 的工具栏顺序。",
    options: [
      { key: "menu", description: "改成下拉菜单", impact: "工具栏更短" },
      { key: "chips", description: "保留筛选芯片", impact: "一眼能看到条件" },
      { key: "both", description: "两种都留", impact: "控件变多" },
    ],
    recommended: "menu",
    suggestion: {
      version: 1,
      option: "menu",
      rationale: "与看板工具栏一致",
      by: "assignment:A-1",
      at: now,
      stale: false,
    },
    plain_summary: {
      changed: "筛选条件从一排芯片改成一个下拉菜单",
      impact: "工具栏只占一行",
      risk: "无",
    },
  },
  "Q-83": {
    ...base,
    id: "Q-83",
    card_id: "C-62",
    blocking: false,
    trigger: "completion_review",
    question: "请你确认：羊圈按 5×5 比例建",
    human_required_reason: "卡片模板规定完成申请由人验收。",
    context: "按 D-437、V-570 缩小范围，LOCK-24 已释放。",
    options: [
      { key: "approve", description: "验收通过", impact: "进入合并或完成" },
      { key: "reject", description: "退回修改", impact: "重新提交完成申请" },
    ],
    recommended: "approve",
    attachments: [
      image("F-1822", "5x5-01-top.png"),
      image("F-1823", "5x5-02-angle.png"),
      image("F-1824", "5x5-03-animals.png"),
      attachment({
        id: "F-1825",
        original_filename: "motion.html",
        mime: "text/html",
        inline: false,
        download_path: "/__c1036img/F-1825.bin",
        thumbnail_path: null,
        uploaded_at: now,
      }),
    ],
    acceptance_criteria_snapshot: [
      "羊圈按 5×5 格建模",
      "亮色、暗色截图各一张",
      "设计总监审核通过",
    ],
    plain_summary: {
      changed: "羊圈占地从 16 格变成 25 格",
      impact: "确认后按 5×5 建正式模型",
      risk: "无",
    },
  },
} as const;
const actions = {
  "H-84": {
    id: "H-84",
    card_id: "C-63",
    instructions: "在外接会话里执行 `/clear`，清空已用满的上下文。",
    why_human: "清理外接会话的上下文",
    expected_return: "是否已执行 /clear",
    status: "open",
    quick_results: [
      { key: "cleared", label: "已执行 /clear", text: "已执行 /clear。" },
      { key: "ended", label: "会话已结束", text: "会话已结束，不需要清理。" },
    ],
  },
  "H-85": {
    id: "H-85",
    card_id: "C-64",
    instructions: "登录后台，创建只读测试账号。",
    why_human: "在外部后台创建测试账号",
    expected_return: "账号已创建",
    status: "open",
  },
} as const;
const cards = {
  "C-60": { title: "1.4 版测试发布", waits: "Q-81" },
  "C-61": { title: "卡片页筛选样式", waits: "Q-82" },
  "C-62": { title: "羊圈比例", waits: "Q-83" },
  "C-63": { title: "外接会话上下文清理", waits: "H-84" },
  "C-64": { title: "外部后台测试账号", waits: "H-85" },
} as const;
type CardKey = keyof typeof cards;
const done = new Set<string>();
const detailBase = cardDetail();
const detail = (id: CardKey): CardDetail => {
  const { title, waits } = cards[id];
  const open = !done.has(waits);
  const action = waits.startsWith("H-")
    ? actions[waits as keyof typeof actions]
    : undefined;
  const q = action ? undefined : decisions[waits as keyof typeof decisions];
  return {
    ...detailBase,
    card: {
      ...detailBase.card,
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
      created_at: "2026-12-19T06:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: q
      ? [
          {
            ...q,
            status: open ? "open" : "resolved",
          } as unknown as DecisionView,
        ]
      : [],
    human_actions: action
      ? [{ ...action, status: open ? "open" : "done" }]
      : [],
    timeline: [
      timelineEntry({
        id: `${id}#1`,
        card_id: id,
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-19T06:00:00.000Z",
      }),
    ],
    counts: { ...detailBase.counts, timeline: 1 },
  } as CardDetail;
};

const answered = (id: string) => {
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
  needsYou: async () =>
    ({
      decisions: [],
      human_actions: [],
      incidents: [],
      pm_held_merges: [],
      attention: [],
      later: [],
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
      counts: { total: list.length, needs_me: 5 - done.size, agent: 0 },
    };
  },
  card: async (_p, id) => detail((id in cards ? id : "C-60") as CardKey),
  attachmentMaxBytes: () => 10 * 1024 * 1024,
  uploadAttachment: () => {
    uploads += 1;
    return Promise.resolve({ id: `F-${9000 + uploads}` });
  },
  recordDecision: (_p, id) => answered(id),
  completeAction: (_p, id) => answered(id),
  completeActionOption: (_p, id) => answered(id),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
