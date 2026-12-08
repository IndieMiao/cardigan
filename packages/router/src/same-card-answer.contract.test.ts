import {
  type CommandState,
  DECISION_OTHER_OPTION,
  type RequestDecisionParams,
  recordDecision,
  requestDecision,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
} from "../../domain/src/commands/test-fixtures.js";
import { routeEvent } from "./route.js";

const pm = actor(4, "pm");
const base: RequestDecisionParams = {
  card_id: id("card", 1),
  category: "feature_detail",
  kind: "choose",
  question: "请你确认：设计验收是否通过",
  context: "设计稿已交付",
  options: [
    { key: "pass", description: "通过", impact: "进入实现" },
    { key: "revise", description: "再改一版", impact: "设计返工" },
  ],
  recommended: "pass",
  affected_cards: [],
  affected_work_items: [],
  blocking: false,
  decider: "human",
  plain_summary: { changed: "确认界面", impact: "决定下一步", risk: "无" },
};

test("C-917: the owner's answer asks the raiser of each other question on the card to check it", () => {
  const io = ports();
  let state: CommandState = fixture();
  const first = value(requestDecision(state, pm, base, io));
  state = apply(state, first);
  const second = value(
    requestDecision(
      state,
      pm,
      { ...base, question: "请你确认：锁定界面和玩家规则" },
      io,
    ),
  );
  state = apply(state, second);
  const answered = value(
    recordDecision(
      state,
      human,
      {
        decision_id: first.data.id,
        option: DECISION_OTHER_OPTION,
        rationale: "按我说的改",
        raw_quote: "按我说的改",
      },
      io,
    ),
  );
  state = apply(state, answered);
  const event = answered.events.find((e) => e.type === "decision_resolved");
  if (!event) throw new Error("no decision_resolved");
  const bells = routeEvent({ event, snapshot: state }).notifications.filter(
    (n) => n.rule === "C-917/same-card answer",
  );
  // PM Office raised it and is active: the bell goes to that Assignment.
  expect(bells).toEqual([
    expect.objectContaining({
      recipient: { kind: "assignment", assignment_id: pm.assignment_id },
      summary: expect.stringContaining(`revises=${second.data.id}`),
    }),
  ]);
  expect(bells[0]?.summary).toContain(first.data.id);

  // Once revised, a later routing of the same answer rings nobody.
  const revised = value(
    requestDecision(
      state,
      pm,
      { ...base, question: "请你确认：锁定界面", revises: second.data.id },
      io,
    ),
  );
  const after = apply(state, revised);
  expect(
    routeEvent({ event, snapshot: after }).notifications.filter(
      (n) => n.rule === "C-917/same-card answer",
    ),
  ).toEqual([]);
});
