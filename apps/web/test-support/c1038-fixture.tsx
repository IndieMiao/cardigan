import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { NeedsAction, NeedsDecision, NeedsPage } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1038: one synthetic Needs You with something in each old tab: a runtime
// incident, a blocking and a non-blocking decision, a merge confirmation, two
// of the owner's actions (one holding a work item), a 张良 action, a PM-held
// merge, two deferred items and two notices. No server, no production data.
Date.now = () => Date.parse(NOW);
const sha = "4f1c2a9e7b3d5c8a0e6f1b2d3c4a5e6f7a8b9c0d";
const minutes = (n: number) => n * 60_000;
const decision = (
  id: string,
  cardId: string,
  title: string,
  overrides: Partial<NeedsDecision> = {},
): NeedsDecision => ({
  id,
  card_id: cardId,
  affected_cards: [cardId],
  related_cards: [{ id: cardId, title }],
  question: `${title}用哪种方案？`,
  context: "合成背景。",
  why: "等你决定",
  status: "open",
  blocking: false,
  decider: "human",
  category: "general",
  trigger: null,
  assignment_id: null,
  waited_ms: minutes(30),
  author_display: "薛宝钗",
  author_role: "frontend_engineer",
  options: [
    { key: "a", description: "方案 A", impact: "改动小" },
    { key: "b", description: "方案 B", impact: "改动大" },
  ],
  recommended: "a",
  plain_summary: {
    changed: `${title}：选一种做法`,
    impact: "选定后继续开发",
    risk: "无",
  },
  merge_confirmation: null,
  ...overrides,
});
const merge = (
  id: string,
  cardId: string,
  title: string,
  overrides: Partial<NeedsDecision> = {},
): NeedsDecision =>
  decision(id, cardId, title, {
    question: `将 ${cardId} 合并到 main？`,
    trigger: "merge_confirmation",
    blocking: true,
    waited_ms: minutes(25),
    options: [
      { key: "merge", description: "合并", impact: "更新基线" },
      { key: "hold", description: "暂缓", impact: "等待" },
      { key: "request_changes", description: "退回修改", impact: "返工" },
    ],
    recommended: "merge",
    plain_summary: {
      changed: `${title}已完成，等你确认合并`,
      impact: "合并后进入主线",
      risk: "无",
    },
    merge_confirmation: {
      blockers: [],
      completion: {
        id: "D-41",
        work_item_id: "W-81",
        summary: "按验收标准完成",
        subject: { kind: "git_head", value: sha },
      },
      deliveries: [],
      reviews: [],
      known_gaps: [],
      pre_merge_checks: [],
      merge_gate_enabled: true,
      merge_check: {
        attempt_id: "00000000-0000-4000-8000-000000000041",
        completion_id: "D-41",
        status: "passed",
        checks: [{ name: "构建", status: "passed", duration_ms: 1000 }],
        updated_at: NOW,
      },
    },
    ...overrides,
  });
const action = (
  id: string,
  cardId: string,
  why: string,
  overrides: Partial<NeedsAction> = {},
): NeedsAction => ({
  id,
  card_id: cardId,
  why,
  instructions: "按说明操作后回传结果。",
  expected_return: "完成情况",
  due: null,
  waited_ms: minutes(40),
  blocked_work_items: [],
  handler: "owner",
  ...overrides,
});
const needs: NeedsPage = {
  incidents: [
    {
      id: "A-31",
      role_id: "frontend_engineer",
      runtime_state: "lost",
      waited_ms: minutes(8),
      card_id: "C-64",
      disconnected_at: NOW,
      lost_at: NOW,
      last_run: null,
    },
  ],
  decisions: [
    decision("Q-92", "C-62", "设置页分组", { waited_ms: minutes(90) }),
    merge("Q-91", "C-61", "合并确认卡精简"),
    decision("Q-93", "C-63", "拍板卡结构", {
      blocking: true,
      waited_ms: minutes(15),
    }),
  ],
  human_actions: [
    action("H-21", "C-65", "在后台创建测试账号", { waited_ms: minutes(120) }),
    action("H-22", "C-66", "连接测试手机", {
      waited_ms: minutes(5),
      blocked_work_items: ["W-90"],
    }),
    action("H-23", "C-67", "张良：更新部署清单", {
      executor: "operator",
      handler: "operator",
    }),
  ],
  pm_held_merges: [
    merge("Q-94", "C-68", "授权清单", {
      decider: "role:pm",
      why: "PM 代确认中",
    }),
  ],
  later: [
    {
      kind: "human_action",
      id: "H-24",
      card_id: "C-69",
      title: "合并后在手机上核对页面",
      waiting_for: "等 C-69 合并",
    },
    {
      kind: "decision",
      id: "Q-95",
      card_id: "C-70",
      title: "下个版本的发布方式",
      waiting_for: "等 C-70 有新交付",
    },
  ],
  notices: [
    {
      id: "N-1",
      kind: "merge",
      source: "auto_merge",
      card_id: "C-71",
      decision_id: "Q-96",
      question: "C-71 已自动合并",
      option: "merge",
      resolved_by: "system",
      body: "系统已按门禁合并。",
      proxy_authority: null,
      at: NOW,
      read: false,
    },
    {
      id: "N-2",
      kind: "decision",
      source: "pm",
      card_id: "C-72",
      decision_id: "Q-97",
      question: "PM 已代拍：沿用默认值",
      option: "a",
      resolved_by: "pm",
      body: "按常驻授权代拍。",
      proxy_authority: "general",
      at: NOW,
      read: true,
    },
  ],
  notices_next_cursor: null,
};
const client = fakeClient({ needsYou: async () => needs });
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
