import { expect, test } from "vitest";
import { card, event, project_id, snapshot } from "./fixtures.js";
import { routeEvent } from "./route.js";

test("C-954: a design card's undecided or missing follow-up rings both PM Office and PM Ops", () => {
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
  const notes = routeEvent({ event: other, snapshot: state }).notifications;
  expect(notes.map((n) => n.recipient.kind).sort()).toEqual([
    "pm_office",
    "pm_ops",
  ]);
  for (const n of notes) {
    expect(n.rule).toBe("C-954/design followup undecided");
    expect(n.summary).toContain("已经在详情拍板了");
    expect(n.summary).toContain("reask");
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
        ...other,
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
      event: other,
      snapshot: snapshot({ cards: [card({ status: "cancelled" })] }),
    }).notifications,
  ).toEqual([]);
});
