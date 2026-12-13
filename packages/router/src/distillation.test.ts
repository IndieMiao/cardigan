import { expect, test } from "vitest";
import { card, event, project_id, snapshot } from "./fixtures.js";
import { routeEvent } from "./route.js";

const human = {
  actor: {
    kind: "human" as const,
    project_id,
    member_id: "M-1",
    project_role: "owner" as const,
    via: "cli" as const,
  },
};
const office = {
  actor: {
    kind: "assignment" as const,
    project_id,
    assignment_id: "A-9",
    role_id: "pm",
    role_version: 1,
    allowed_tools: [],
    capabilities: [],
  },
};
const kinds = (
  e: ReturnType<typeof event>,
  state = snapshot({ cards: [card({ status: "done" })] }),
) =>
  routeEvent({ event: e, snapshot: state }).notifications.map((n) => ({
    to: n.recipient.kind,
    rule: n.rule,
    summary: n.summary,
  }));

test("C-958: the owner's request, return and confirmation ring PM Office", () => {
  const requested = kinds(
    event(
      "distillation_requested",
      { number: 1, note: "提炼成全 app 的提交样式" },
      human,
    ),
  );
  expect(requested).toHaveLength(1);
  expect(requested[0]?.to).toBe("pm_office");
  expect(requested[0]?.rule).toBe("C-958/distillation");
  expect(requested[0]?.summary).toContain("提炼成全 app 的提交样式");
  expect(requested[0]?.summary).toContain("propose_memory_change");

  const returned = kinds(
    event(
      "distillation_returned",
      { number: 1, note: "例子换成设置页" },
      human,
    ),
  );
  expect(returned.map((n) => n.to)).toEqual(["pm_office"]);
  expect(returned[0]?.summary).toContain("例子换成设置页");

  const effective = kinds(
    event(
      "distillation_effective",
      { number: 1, affected_pages: ["背包页", "任务页"], memory: [] },
      human,
    ),
  );
  expect(effective.map((n) => n.to)).toEqual(["pm_office"]);
  expect(effective[0]?.summary).toContain("背包页、任务页");
});

test("C-958: a draft ready for the owner reaches Needs You; a UI draft waits for the design check", () => {
  expect(
    kinds(
      event(
        "distillation_drafted",
        { number: 2, status: "awaiting_owner" },
        office,
      ),
    ).map((n) => n.to),
  ).toEqual(["needs_you"]);
  expect(
    kinds(
      event(
        "distillation_drafted",
        { number: 2, status: "design_review" },
        office,
      ),
    ),
  ).toEqual([]);
  expect(
    kinds(
      event(
        "distillation_design_checked",
        { number: 2, review_id: "V-3" },
        office,
      ),
    ).map((n) => n.to),
  ).toEqual(["needs_you"]);
  // Agent copies of owner events and cancelled cards stay silent.
  expect(kinds(event("distillation_requested", { number: 1 }, office))).toEqual(
    [],
  );
  expect(
    kinds(
      event("distillation_requested", { number: 1 }, human),
      snapshot({ cards: [card({ status: "cancelled" })] }),
    ),
  ).toEqual([]);
});
