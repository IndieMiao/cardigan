import { beforeEach, expect, test } from "vitest";
import {
  type CommandState,
  DECISION_OTHER_OPTION,
  type Decision,
  decisionActionView,
  decisionPossiblyStale,
  ownerPendingDecisions,
  type RequestDecisionParams,
  recordDecision,
  requestDecision,
  sameCardPendingDecisions,
} from "../index.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

/**
 * C-917, synthetic SEN-C-515: PM raised Q-834 (design acceptance) and Q-835
 * (lock the screens and player rules) on one card for the owner. The owner
 * answered Q-834 with “其他” in the card details; Q-835 stayed in Needs You.
 */
const pm = actor(4, "pm");
const card = id("card", 1);
let io = ports();
beforeEach(() => {
  const base = ports();
  let n = 833;
  io = {
    ...base,
    ids: {
      ...base.ids,
      next: ((project, kind) =>
        kind === "decision"
          ? id("decision", ++n)
          : base.ids.next(project, kind)) as typeof base.ids.next,
    },
  };
});

const summary = { changed: "确认界面", impact: "决定下一步", risk: "无" };
const acceptance: RequestDecisionParams = {
  card_id: card,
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
  plain_summary: summary,
};
const lock: RequestDecisionParams = {
  ...acceptance,
  question: "请你确认：锁定界面和玩家规则",
  context: "按当前设计稿锁定",
  options: [
    { key: "lock", description: "锁定", impact: "按稿实现" },
    { key: "wait", description: "暂不锁定", impact: "等设计" },
  ],
  recommended: "lock",
};

function raiseBoth(state: CommandState = fixture()) {
  const first = value(requestDecision(state, pm, acceptance, io));
  state = apply(state, first);
  const second = value(requestDecision(state, pm, lock, io));
  state = apply(state, second);
  return { state, q834: first.data, q835: second.data };
}
const decision = (state: CommandState, q: Decision) =>
  state.decisions.find((d) => d.id === q.id) as Decision;
const answerOther = (state: CommandState, q: Decision, words: string) =>
  recordDecision(
    state,
    human,
    {
      decision_id: q.id,
      option: DECISION_OTHER_OPTION,
      rationale: words,
      raw_quote: words,
    },
    io,
  );

test("C-917: two owner questions on one card list each other with title and raiser", () => {
  const { state, q834, q835 } = raiseBoth();
  expect([q834.id, q835.id]).toEqual(["Q-834", "Q-835"]);
  expect(ownerPendingDecisions(state, card).map((q) => q.id)).toEqual([
    "Q-834",
    "Q-835",
  ]);
  expect(sameCardPendingDecisions(state, q834).map((q) => q.id)).toEqual([
    "Q-835",
  ]);
  const view = decisionActionView(state, q835);
  expect(view.same_card_pending).toEqual(["Q-834"]);
  expect(view.possibly_stale).toBeNull();
  // A question of another card is not counted.
  const elsewhere = value(
    requestDecision(state, pm, { ...lock, card_id: id("card", 2) }, io),
  );
  const more = apply(state, elsewhere);
  expect(sameCardPendingDecisions(more, q835).map((q) => q.id)).toEqual([
    "Q-834",
  ]);
  expect(sameCardPendingDecisions(more, elsewhere.data)).toEqual([]);
});

test("C-917: answering Q-834 (其他) marks Q-835 possibly stale; it still accepts an answer, Q-834 refuses a second one", () => {
  let { state, q834, q835 } = raiseBoth();
  state = apply(state, value(answerOther(state, q834, "按我刚说的改")));
  expect(ownerPendingDecisions(state, card).map((q) => q.id)).toEqual([
    "Q-835",
  ]);
  expect(sameCardPendingDecisions(state, decision(state, q835))).toEqual([]);
  expect(decisionPossiblyStale(state, decision(state, q835))).toEqual({
    decision_id: "Q-834",
    at: expect.any(String),
  });
  expect(
    decisionActionView(state, decision(state, q835)).possibly_stale,
  ).toMatchObject({ decision_id: "Q-834" });
  // The answered question itself carries no mark.
  expect(decisionPossiblyStale(state, decision(state, q834))).toBeUndefined();

  // A second answer to Q-834 is still refused.
  for (const again of [
    answerOther(state, q834, "再答一次"),
    recordDecision(
      state,
      human,
      {
        decision_id: q834.id,
        option: "pass",
        rationale: "通过",
        raw_quote: "通过",
      },
      io,
    ),
  ]) {
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("illegal_transition");
  }

  // The mark does not hold the owner back.
  const answered = value(
    recordDecision(
      state,
      human,
      {
        decision_id: q835.id,
        option: "lock",
        rationale: "锁定",
        raw_quote: "锁定",
      },
      io,
    ),
  );
  expect(answered.data.status).toBe("resolved");
  state = apply(state, answered);
  expect(decisionPossiblyStale(state, decision(state, q835))).toBeUndefined();
});

test("C-917: the raiser revises Q-835 in place (options, attachments) and the mark clears", () => {
  let { state, q834, q835 } = raiseBoth();
  state = apply(state, value(answerOther(state, q834, "改成两步")));
  expect(decisionPossiblyStale(state, decision(state, q835))).toBeDefined();
  const revised = value(
    requestDecision(
      state,
      pm,
      {
        ...lock,
        revises: q835.id,
        context: "按 Q-834 的答复改为两步锁定",
        options: [
          { key: "lock_first", description: "先锁界面", impact: "规则后定" },
          { key: "wait", description: "暂不锁定", impact: "等设计" },
        ],
        recommended: "lock_first",
        // Kept as raised; what is sent here is ignored.
        blocking: true,
        affected_work_items: [id("work_item", 1)],
      },
      io,
    ),
  );
  expect(revised.data).toMatchObject({
    id: "Q-835",
    status: "open",
    decider: "human",
    blocking: false,
    affected_work_items: [],
    recommended: "lock_first",
  });
  expect(revised.events.map((e) => e.type)).toEqual(["decision_revised"]);
  expect(revised.timeline[0]?.body).toContain("Q-835");
  state = apply(state, revised);
  expect(state.decisions.filter((q) => q.id === "Q-835")).toHaveLength(1);
  expect(decisionPossiblyStale(state, decision(state, q835))).toBeUndefined();
  expect(decision(state, q835).options.map((o) => o.key)).toEqual([
    "lock_first",
    "wait",
  ]);
  // The work item was not paused by the ignored `blocking`.
  expect(
    state.work_items.find((w) => w.id === id("work_item", 1))?.status,
  ).toBe("in_progress");
});

test("C-917: only the raiser revises its own open question, with the same card, kind and category", () => {
  let { state, q834, q835 } = raiseBoth();
  const refused = (
    who: typeof pm,
    p: RequestDecisionParams,
    code: string,
    at = state,
  ) => {
    const result = requestDecision(at, who, p, io);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(code);
  };
  // Another Assignment, the human.
  refused(actor(1), { ...lock, revises: q835.id }, "unauthorized");
  refused(human as typeof pm, { ...lock, revises: q835.id }, "unauthorized");
  // Fields that would move the question elsewhere.
  refused(
    pm,
    { ...lock, revises: q835.id, card_id: id("card", 2) },
    "validation_failed",
  );
  refused(
    pm,
    { ...lock, revises: q835.id, category: "spending" },
    "validation_failed",
  );
  refused(
    pm,
    {
      ...lock,
      revises: q835.id,
      ready_when: { kind: "card_merged", card_id: id("card", 2) },
    },
    "validation_failed",
  );
  // Options follow the same rules as a new question.
  refused(
    pm,
    { ...lock, revises: q835.id, recommended: "missing" },
    "validation_failed",
  );
  // An answered question cannot be revised.
  state = apply(state, value(answerOther(state, q834, "好")));
  refused(pm, { ...acceptance, revises: q834.id }, "illegal_transition");
});

test("C-917: answers by PM or on another card, and system questions, never mark", () => {
  const { state, q834, q835 } = raiseBoth();
  // Another card's answer by the owner.
  const elsewhere = value(
    requestDecision(state, pm, { ...lock, card_id: id("card", 2) }, io),
  );
  let other = apply(state, elsewhere);
  other = apply(other, value(answerOther(other, elsewhere.data, "好")));
  expect(decisionPossiblyStale(other, decision(other, q835))).toBeUndefined();
  // A question raised after the owner's answer is current.
  let after = apply(state, value(answerOther(state, q834, "好")));
  const fresh = value(
    requestDecision(
      after,
      pm,
      { ...lock, question: "请你确认：规则第二版" },
      io,
    ),
  );
  after = apply(after, fresh);
  expect(decisionPossiblyStale(after, fresh.data)).toBeUndefined();
  // A system question is not the raiser's to revise, so it is never marked.
  const system: Decision = { ...decision(after, q835), raised_by: "system" };
  expect(
    decisionPossiblyStale(
      {
        ...after,
        decisions: after.decisions.map((q) =>
          q.id === system.id ? system : q,
        ),
      },
      system,
    ),
  ).toBeUndefined();
});

test("C-920, synthetic SEN-C-539: the owner answers the newer Q-854; the older Q-852 still waits, marked", () => {
  const numbers = [852, 854];
  const base = ports();
  const local = {
    ...base,
    ids: {
      ...base.ids,
      next: ((project, kind) =>
        kind === "decision"
          ? id("decision", numbers.shift() ?? 0)
          : base.ids.next(project, kind)) as typeof base.ids.next,
    },
  };
  let state = fixture();
  const older = value(requestDecision(state, pm, lock, local));
  state = apply(state, older);
  const newer = value(
    requestDecision(
      state,
      pm,
      { ...lock, question: "请你确认：新版关卡规则" },
      local,
    ),
  );
  state = apply(state, newer);
  expect([older.data.id, newer.data.id]).toEqual(["Q-852", "Q-854"]);
  state = apply(
    state,
    value(
      recordDecision(
        state,
        human,
        {
          decision_id: newer.data.id,
          option: "lock",
          rationale: "锁定",
          raw_quote: "锁定",
        },
        local,
      ),
    ),
  );
  expect(ownerPendingDecisions(state, card).map((q) => q.id)).toEqual([
    "Q-852",
  ]);
  expect(decisionPossiblyStale(state, decision(state, older.data))).toEqual({
    decision_id: "Q-854",
    at: expect.any(String),
  });
});
