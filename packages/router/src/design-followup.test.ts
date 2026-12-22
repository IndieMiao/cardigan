import { expect, test } from "vitest";
import {
  card,
  decision,
  delivery,
  event,
  project_id,
  snapshot,
} from "./fixtures.js";
import { routeEvent } from "./route.js";

test("C-954: a design card's missing follow-up or code-changing scheme rings both PM Office and PM Ops; C-1077: “其他” rings with its decision instead", () => {
  const state = snapshot({ cards: [card({ status: "review" })] });
  const other = event(
    "design_outcome_undecided",
    { reason: "other", decision_id: "Q-7", raw_quote: "已经在详情拍板了" },
    {
      actor: {
        kind: "human" as const,
        project_id,
        member_id: "M-1",
        project_role: "owner" as const,
        via: "cli" as const,
      },
    },
  );
  expect(routeEvent({ event: other, snapshot: state }).notifications).toEqual(
    [],
  );
  const code = event(
    "design_outcome_undecided",
    { reason: "needs_implementation_card", decision_id: "Q-7" },
    { actor: other.actor },
  );
  const notes = routeEvent({ event: code, snapshot: state }).notifications;
  expect(notes.map((n) => n.recipient.kind).sort()).toEqual([
    "pm_office",
    "pm_ops",
  ]);
  for (const n of notes) {
    expect(n.rule).toBe("C-954/design followup undecided");
    expect(n.summary).toContain("实现卡");
  }
  const missing = event(
    "design_followups_missing",
    { key: "[]", reason: "缺后续去向" },
    { actor: { kind: "system", project_id } },
  );
  expect(
    routeEvent({ event: missing, snapshot: state })
      .notifications.map((n) => n.recipient.kind)
      .sort(),
  ).toEqual(["pm_office", "pm_ops"]);
  // Agent-authored copies and cancelled cards stay silent.
  expect(
    routeEvent({
      event: {
        ...code,
        actor: {
          kind: "assignment",
          project_id,
          assignment_id: "A-1",
          role_id: "pm",
          role_version: 1,
          allowed_tools: [],
          capabilities: [],
        },
      },
      snapshot: state,
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: code,
      snapshot: snapshot({ cards: [card({ status: "cancelled" })] }),
    }).notifications,
  ).toEqual([]);
});

const owner = {
  kind: "human" as const,
  project_id,
  member_id: "M-1",
  project_role: "owner" as const,
  via: "web" as const,
};
const review = decision({
  id: "Q-60",
  raised_by: "system",
  trigger: "completion_review",
  kind: "approve",
  target: { delivery_id: "D-145" },
  status: "resolved",
  options: [
    { key: "A", description: "方案 A", impact: "验收通过" },
    { key: "reject", description: "需要修改", impact: "退回设计" },
  ],
  resolution: { option: "_other", raw_quote: "重新设计，浅色主题" },
});

test("C-1077: “其他” on a completion review asks PM Office to carry the words out, never to raise it again", () => {
  const state = snapshot({
    cards: [card({ status: "review" })],
    decisions: [review],
  });
  const notes = routeEvent({
    event: event("decision_resolved", { decision_id: "Q-60" }),
    snapshot: state,
  }).notifications;
  const office = notes.filter((n) => n.recipient.kind === "pm_office");
  expect(office).toHaveLength(1);
  expect(office[0]?.rule).toBe("C-1077/completion review other");
  for (const part of ["重新设计，浅色主题", "other_reading", "reject"])
    expect(office[0]?.summary).toContain(part);
  expect(office[0]?.summary).not.toContain("reask");
  expect(notes.some((n) => n.recipient.kind === "pm_ops")).toBe(false);
});

test("C-1077: a returned completion wakes its author with the owner's words; a reading is shown to the owner and a withdrawn return stops the rework", () => {
  const state = snapshot({
    cards: [card({ status: "in_progress" })],
    decisions: [review],
    deliveries: [delivery("D-145", { kind: "card_completion" })],
  });
  const rework = routeEvent({
    event: event("completion_reviewed", {
      decision_id: "Q-60",
      delivery_id: "D-145",
      verdict: "reject",
      rework_allowed: true,
      rework_note: "重新设计，浅色主题",
    }),
    snapshot: state,
  }).notifications.find((n) => n.recipient.kind === "assignment");
  expect(rework).toMatchObject({
    recipient: { assignment_id: "A-1" },
    rule: "6.4/review rejected",
  });
  expect(rework?.summary).toContain("重新设计，浅色主题");
  const pm = {
    kind: "assignment" as const,
    project_id,
    assignment_id: "A-3",
    role_id: "pm",
    role_version: 1,
    allowed_tools: [],
    capabilities: [],
  };
  const read = (payload: Record<string, unknown>, actor = pm) =>
    routeEvent({
      event: event(
        "other_answer_read",
        { decision_id: "Q-60", delivery_id: "D-145", ...payload },
        { actor },
      ),
      snapshot: state,
    }).notifications;
  const first = read({ option: "reject", raw_quote: "重新设计，浅色主题" });
  expect(first.map((n) => n.recipient.kind)).toEqual(["needs_you"]);
  expect(first[0]?.summary).toContain("按你在 Q-60 的原话");
  expect(first[0]?.summary).toContain("需要修改");
  const revised = read(
    { option: "A", previous_option: "reject", raw_quote: "选 A" },
    owner as never,
  );
  expect(revised.map((n) => n.recipient.kind)).toEqual(["assignment"]);
  expect(revised[0]?.summary).toContain("退回已撤回");
});

test("C-1078: schemes updated on the unanswered review ring nobody again, so the owner is pushed once", () => {
  const pending = decision({
    ...review,
    id: "Q-68",
    status: "open",
    decider: "human",
    resolution: undefined,
    options: [
      { key: "A", description: "方案 A（见图 A-2）", impact: "验收通过" },
      { key: "reject", description: "需要修改", impact: "退回设计" },
    ],
  });
  const state = snapshot({
    cards: [card({ status: "review" })],
    decisions: [pending],
  });
  const asked = routeEvent({
    event: event("decision_requested", { decision_id: "Q-68" }),
    snapshot: state,
  }).notifications;
  expect(asked.filter((n) => n.recipient.kind === "needs_you")).toHaveLength(1);
  expect(
    routeEvent({
      event: event("decision_revised", {
        decision_id: "Q-68",
        delivery_id: "D-145",
      }),
      snapshot: state,
    }).notifications,
  ).toEqual([]);
});
