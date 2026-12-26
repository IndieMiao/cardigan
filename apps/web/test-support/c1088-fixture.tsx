import { EXPERIMENT_PATCH_MIME } from "@cardigan/domain";
import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type {
  AttachmentView,
  CardDetail,
  CardListItem,
  ExperimentVersionsView,
  NeedsPage,
  TemplateView,
} from "../src/api.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1088: one experiment card iterated v1→v2→v3 on synthetic data. C-70 is in
// review (v1 and v2 returned with the owner's words, v3 waiting for the
// owner); C-71 is done (v3 promoted). Each version carries its system patch,
// an install package and a screenshot (inline SVG). No backend, fixed clock.
const now = "2026-12-27T08:00:00.000Z";
Date.now = () => Date.parse(now);

const screenshot = (n: number) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="640"><rect width="360" height="640" fill="#eef2f7"/><rect x="40" y="${520 - n * 40}" width="${180 + n * 30}" height="${40 + n * 8}" rx="8" fill="${["#94a3b8", "#475569", "#1e293b"][n - 1]}"/><text x="40" y="80" font-size="32" font-family="sans-serif" fill="#334155">v${n}</text></svg>`,
  )}`;
const files = (card_id: string, n: number): AttachmentView[] => {
  const on = { kind: "delivery", id: `D-${card_id.slice(2)}${n}` };
  const base = { uploaded_at: now, attach_to: on, basis: null };
  return [
    attachment({
      ...base,
      id: `attachment-${card_id.slice(2)}${n}1`,
      mime: EXPERIMENT_PATCH_MIME,
      original_filename: `${card_id}-W-1-v${n}.patch`,
      uploaded_by: "system",
      size: 2048 * n,
      inline: false,
      thumbnail_path: null,
    }),
    attachment({
      ...base,
      id: `attachment-${card_id.slice(2)}${n}2`,
      mime: "application/vnd.android.package-archive",
      original_filename: `demo-v${n}.apk`,
      size: 18_000_000 + n * 1000,
      inline: false,
      thumbnail_path: null,
    }),
    attachment({
      ...base,
      id: `attachment-${card_id.slice(2)}${n}3`,
      original_filename: `screen-v${n}.png`,
      download_path: screenshot(n),
      thumbnail_path: screenshot(n),
      preview_path: screenshot(n),
    }),
  ];
};
const words = ["按钮再大一点，放到右下角", "颜色改深一些", "可以，直接转正"];
const versions = (
  card_id: string,
  last: "open" | "adopt_promote",
): ExperimentVersionsView => ({
  versions: [1, 2, 3].map((n) => {
    const attachments = files(card_id, n);
    const answered = n < 3 || last !== "open";
    return {
      version: n,
      delivery_id: `D-${card_id.slice(2)}${n}`,
      summary: [
        "可行：悬浮按钮能挡住 90% 的误触，冷启动多 40ms",
        "按意见放大按钮并移到右下角；误触降到 4%",
        "按意见加深配色；对比度 7.1:1，其余不变",
      ][n - 1] as string,
      status: n === 3 ? "accepted" : "superseded",
      head_sha: String(4 + n).repeat(40),
      ...(n > 1 ? { previous_head_sha: String(3 + n).repeat(40) } : {}),
      commits: n,
      attachment_ids: attachments.map((a) => a.id),
      attachments,
      review: { id: `V-${card_id.slice(2)}${n}`, verdict: "pass" },
      owner: answered
        ? {
            decision_id: `Q-${card_id.slice(2)}${n}`,
            status: "resolved",
            option: n < 3 ? "reject" : "adopt_promote",
            choice: n < 3 ? "再改一版" : "采纳：直接转正",
            words: words[n - 1] as string,
          }
        : { decision_id: `Q-${card_id.slice(2)}${n}`, status: "open" },
    };
  }),
  ...(last === "open"
    ? {}
    : {
        conclusion: {
          option: "adopt_promote",
          choice: "采纳：直接转正",
          decision_id: `Q-${card_id.slice(2)}3`,
        },
      }),
});
const template: TemplateView = {
  id: "experiment",
  title: "实验",
  description: "",
  version: 2,
  builtin: true,
  status: "active",
  requires_repo: true,
  merge: "none",
  require_acceptance_criteria: true,
  primary_work_item_key: "experiment",
  work_items: [],
  completion: { mode: "review", reviewer: "human" },
};
const cards = {
  "C-70": { status: "review", last: "open" },
  "C-71": { status: "done", last: "adopt_promote" },
} as const;
type CardKey = keyof typeof cards;
const detail = (id: CardKey): CardDetail => {
  const { status, last } = cards[id];
  return cardDetail({
    card: {
      ...card,
      id,
      title: "首页加悬浮快捷按钮（实验）",
      goal: "试一下首页悬浮按钮能不能减少误触；不合进主线。",
      acceptance_criteria: ["真机上误触率和冷启动时间的对比"],
      status,
      ...(status === "done" ? { resolution: "done" } : {}),
      template: "experiment",
      template_version: 2,
      merge_policy: "none",
      why: status === "done" ? "已完成" : "等你验收第 3 版",
      waiting_on: [],
      next_owners: [],
    },
    template,
    experiment_versions: versions(id, last),
  });
};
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
      counts: { total: list.length, needs_me: 1, agent: 0 },
    };
  },
  card: async (_p, id) => detail((id in cards ? id : "C-70") as CardKey),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
