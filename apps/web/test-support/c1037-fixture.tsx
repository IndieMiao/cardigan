import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import type { NeedsDecision, NeedsPage } from "../src/api.js";
import { fakeClient, NOW } from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1037: synthetic merge confirmations for Needs You, one per `?case=`:
// ready (checks passed), failed (check failed, a must-fix item and a gap
// with a precondition), suggested (a fresh merge suggestion and an open
// optional verifier) and pm (a PM-held confirmation before takeover).
// No server, no production data; writes resolve at once (`?fail` refuses).
Date.now = () => Date.parse(NOW);
const params = new URLSearchParams(location.search);
const scenario = params.get("case") ?? "ready";
const sha = "4f1c2a9e7b3d5c8a0e6f1b2d3c4a5e6f7a8b9c0d";
const base = (id: string, cardId: string, title: string): NeedsDecision => ({
  id,
  card_id: cardId,
  affected_cards: [cardId],
  related_cards: [{ id: cardId, title }],
  question: `将 ${cardId} 合并到 main？`,
  context: "合并后无需额外操作。",
  why: "等你确认",
  status: "open",
  blocking: true,
  decider: "human",
  category: "general",
  trigger: "merge_confirmation",
  assignment_id: null,
  waited_ms: 25 * 60_000,
  author_display: "薛宝钗",
  author_role: "frontend_engineer",
  card_priority: 2,
  options: [
    { key: "merge", description: "合并", impact: "更新基线" },
    { key: "hold", description: "暂缓", impact: "等待" },
    { key: "request_changes", description: "退回修改", impact: "返工" },
  ],
  recommended: "merge",
  plain_summary: {
    changed: "合并确认卡只留一个主按钮，其余动作收进“更多”菜单",
    impact: "确认合并一次点击；暂缓、退回要多点一下",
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
    deliveries: [
      {
        id: "D-40",
        work_item_id: "W-81",
        work_item_title: "前端开发",
        summary: "精简合并确认卡的按钮和输入",
        subject: { kind: "git_head", value: sha },
        author_display: "薛宝钗",
      },
    ],
    reviews: ["界面验收", "代码审核"].map((work_item_title, i) => ({
      id: `V-${i + 51}`,
      work_item_id: `W-${i + 82}`,
      delivery_id: "D-40",
      work_item_title,
      role_id: null,
      kind: "code",
      verdict: "pass",
      target_sha: sha,
      issues: [],
    })),
    known_gaps: [],
    pre_merge_checks: [],
    merge_gate_enabled: true,
    merge_check: {
      attempt_id: "00000000-0000-4000-8000-000000000041",
      completion_id: "D-41",
      status: "passed",
      checks: ["类型检查", "组件测试", "构建"].map((name) => ({
        name,
        status: "passed",
        duration_ms: 1000,
      })),
      updated_at: NOW,
    },
  },
});
const decision = (): NeedsDecision => {
  const q = base("Q-91", "C-61", "合并确认卡精简");
  const merge = q.merge_confirmation;
  if (!merge?.merge_check) throw new Error("Missing merge fixture");
  if (scenario === "failed")
    return {
      ...q,
      merge_confirmation: {
        ...merge,
        blockers: ["合并检查：未通过", "代码审核（W-83）：有必须修复的问题"],
        reviews: merge.reviews.map((review, i) =>
          i === 1
            ? {
                ...review,
                verdict: "fail",
                issues: [
                  {
                    severity: "major",
                    must_fix: true,
                    description: "更多菜单关闭后焦点没有回到 ⋯ 按钮",
                    pre_existing: false,
                  },
                ],
              }
            : review,
        ),
        known_gaps: [
          {
            description: "窄屏底部弹出对话框未在真机核对",
            precondition: "合并后在手机上看一遍",
          },
        ],
        merge_check: {
          ...merge.merge_check,
          status: "failed",
          summary: "组件测试：NeedsYouPage 2 项断言失败",
        },
      },
    };
  if (scenario === "suggested")
    return {
      ...q,
      suggestion: {
        option: "merge",
        rationale: "合并检查、界面验收和代码审核均通过",
        stale: false,
        at: NOW,
        by: "assignment:A-1",
      },
      merge_confirmation: {
        ...merge,
        optional_pending: [{ id: "W-84", title: "独立复核" }],
      },
    };
  if (scenario === "pm")
    return { ...q, decider: "role:pm", why: "PM 代确认中" };
  return q;
};
const q = decision();
const needs: NeedsPage =
  scenario === "pm"
    ? { decisions: [], pm_held_merges: [q], human_actions: [], incidents: [] }
    : { decisions: [q], human_actions: [], incidents: [] };
const client = fakeClient({
  needsYou: async () => needs,
  ...(params.has("fail")
    ? {
        recordDecision: async () => {
          throw new Error("示意失败：服务暂时不可用");
        },
      }
    : {}),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
