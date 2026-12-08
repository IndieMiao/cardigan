import { describe, expect, test } from "vitest";
import type { Actor, Assignment, Decision } from "../entities.js";
import {
  type CommandEffect,
  type CommandState,
  holdsStandingOnlyTools,
  listNeedsYou,
  projectSnapshot,
  type Result,
  ROLE_TOOL_ALLOWLISTS,
  requestDecision,
  standingTools,
  withdrawDecision,
} from "../index.js";
import { transition } from "../transitions.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  ports,
  role,
  value,
  withStandingHostOps,
} from "./test-fixtures.js";

const PLAIN = {
  changed: "测试用的改动说明",
  impact: "测试用的影响",
  risk: "无",
};

function setup() {
  let state: CommandState = fixture();
  const io = ports();
  const { work_item_id: _work, ...base } = assignment(4, "pm");
  const ops: Assignment = { ...base, scope: "standing", standing_mode: "ops" };
  const office: Assignment = {
    ...base,
    id: id("assignment", 5),
    scope: "standing",
    standing_mode: "office",
  };
  state = {
    ...state,
    assignments: [
      ...state.assignments.filter((a) => a.id !== ops.id),
      ops,
      office,
    ],
  };
  const identity = (a: Assignment): Actor => ({
    kind: "assignment",
    project_id: human.project_id,
    assignment_id: a.id,
    ...role("pm"),
    allowed_tools: standingTools(
      role("pm").allowed_tools,
      a.standing_mode ?? "ops",
    ),
  });
  function commit<T>(result: Result<CommandEffect<T>>) {
    const effect = value(result);
    state = apply(state, effect);
    return effect;
  }
  const request = (
    p: { card?: number; blocking?: boolean; by?: Actor } = {},
  ): Decision =>
    commit(
      requestDecision(
        state,
        p.by ?? identity(office),
        {
          card_id: id("card", p.card ?? 1),
          category: "spending",
          kind: "choose",
          question: "请你确认：买更大的测试机",
          context: "现有机器不够用",
          options: [
            { key: "buy", description: "购买", impact: "每月多花钱" },
            { key: "wait", description: "再等等", impact: "检查继续排队" },
          ],
          recommended: "wait",
          affected_cards: [],
          affected_work_items: p.blocking ? [id("work_item", 1)] : [],
          blocking: !!p.blocking,
          decider: "human",
          plain_summary: PLAIN,
        },
        io,
      ),
    ).data;
  const withdraw = (
    p: Parameters<typeof withdrawDecision>[2],
    who: Actor = identity(office),
  ) => withdrawDecision(state, who, p, io);
  return {
    get state() {
      return state;
    },
    set state(next: CommandState) {
      state = next;
    },
    commit,
    request,
    withdraw,
    office: identity(office),
    ops: identity(ops),
  };
}

const needsYou = (state: CommandState) =>
  value(listNeedsYou(state, human)).data.decisions.map((q) => q.id);
const openOnCard = (state: CommandState, card = 1) =>
  value(projectSnapshot(state, human)).data.cards.find(
    (c) => c.id === id("card", card),
  )?.open_decisions;
const rejected = (result: Result<unknown>, code: string) =>
  expect(result).toMatchObject({ ok: false, error: { code } });

describe("C-921 withdraw_decision", () => {
  test("decision state machine: open may be withdrawn or superseded, answered may not be withdrawn", () => {
    expect(transition("decision", "open", "withdraw")).toEqual({
      ok: true,
      value: "withdrawn",
    });
    expect(transition("decision", "open", "supersede")).toEqual({
      ok: true,
      value: "superseded",
    });
    for (const from of ["resolved", "withdrawn", "superseded"] as const)
      expect(transition("decision", from, "withdraw")).toMatchObject({
        ok: false,
      });
  });

  test("the standing PM withdraws an open decision: it leaves Needs You and the card, the timeline keeps who and why", () => {
    const f = setup();
    const q = f.request();
    expect(needsYou(f.state)).toEqual([q.id]);
    expect(openOnCard(f.state)).toEqual([q.id]);
    const effect = f.commit(
      f.withdraw({ decision_id: q.id, reason: "  已改用卡上的现成机器  " }),
    );
    expect(effect.data).toMatchObject({ id: q.id, status: "withdrawn" });
    expect(effect.data.superseded_by).toBeUndefined();
    expect(needsYou(f.state)).toEqual([]);
    expect(openOnCard(f.state)).toEqual([]);
    expect(effect.events).toMatchObject([
      {
        type: "decision_withdrawn",
        card_id: id("card", 1),
        payload: {
          decision_id: q.id,
          reason: "已改用卡上的现成机器",
          by: `assignment:${id("assignment", 5)}`,
        },
      },
    ]);
    expect(effect.timeline).toMatchObject([
      {
        type: "system",
        author: `assignment:${id("assignment", 5)}`,
        decision_id: q.id,
        body: expect.stringContaining("已改用卡上的现成机器"),
      },
    ]);
  });

  test("PM Ops marks a decision superseded by another one on the same card", () => {
    const f = setup();
    const old = f.request();
    const replacement = f.request();
    const effect = f.commit(
      f.withdraw(
        {
          decision_id: old.id,
          reason: "新拍板合并了两个问题",
          superseded_by: replacement.id,
        },
        f.ops,
      ),
    );
    expect(effect.data).toMatchObject({
      status: "superseded",
      superseded_by: replacement.id,
    });
    expect(needsYou(f.state)).toEqual([replacement.id]);
    expect(openOnCard(f.state)).toEqual([replacement.id]);
    expect(effect.events).toMatchObject([
      {
        type: "decision_superseded",
        payload: {
          decision_id: old.id,
          superseded_by: replacement.id,
          reason: "新拍板合并了两个问题",
          by: `assignment:${id("assignment", 4)}`,
        },
      },
    ]);
    expect(effect.timeline[0]?.body).toContain(replacement.id);
    expect(effect.timeline[0]?.refs).toEqual([
      { kind: "decision", id: old.id },
      { kind: "decision", id: replacement.id },
    ]);
  });

  test("blocked work resumes on withdrawal, but stays held while a replacing blocking decision is open", () => {
    const f = setup();
    const first = f.request({ blocking: true });
    const work = () =>
      f.state.work_items.find((w) => w.id === id("work_item", 1));
    expect(work()?.status).toBe("waiting_decision");
    const second = f.request({ blocking: true });
    const superseded = f.commit(
      f.withdraw({
        decision_id: first.id,
        reason: "由新拍板代替",
        superseded_by: second.id,
      }),
    );
    expect(work()?.status).toBe("waiting_decision");
    expect(superseded.events[0]?.payload).toMatchObject({
      resume_work_items: [],
    });
    const withdrawn = f.commit(
      f.withdraw({ decision_id: second.id, reason: "不用再问了" }),
    );
    expect(work()?.status).toBe("in_progress");
    expect(withdrawn.events[0]?.payload).toMatchObject({
      resume_work_items: [id("work_item", 1)],
    });
  });

  test("a reason is required", () => {
    const f = setup();
    const q = f.request();
    for (const reason of ["", "   "])
      rejected(f.withdraw({ decision_id: q.id, reason }), "validation_failed");
  });

  test("answered, withdrawn and superseded decisions are refused with their state", () => {
    const f = setup();
    for (const status of [
      "resolved",
      "provisional",
      "withdrawn",
      "superseded",
      "revoked",
    ] as const) {
      const q = f.request();
      f.state = {
        ...f.state,
        decisions: f.state.decisions.map((d) =>
          d.id === q.id ? { ...d, status } : d,
        ),
      };
      const result = f.withdraw({ decision_id: q.id, reason: "重复" });
      rejected(result, "illegal_transition");
      expect(!result.ok && result.error.message).toContain("只有待拍的拍板");
    }
  });

  test("system-raised decisions are refused", () => {
    const f = setup();
    const q = f.request();
    for (const patch of [
      { raised_by: "system" as const },
      { trigger: "merge_confirmation" as const },
      { trigger: "completion_review" as const },
      { trigger: "review_limit" as const },
    ]) {
      const state = {
        ...f.state,
        decisions: f.state.decisions.map((d) =>
          d.id === q.id ? ({ ...d, ...patch } as Decision) : d,
        ),
      };
      const result = withdrawDecision(
        state,
        f.office,
        { decision_id: q.id, reason: "不需要" },
        ports(),
      );
      rejected(result, "unauthorized");
      expect(!result.ok && result.error.message).toContain("系统自动发起");
    }
  });

  test("the replacement must be another live decision on the same card", () => {
    const f = setup();
    const q = f.request();
    rejected(
      f.withdraw({ decision_id: q.id, reason: "x", superseded_by: q.id }),
      "validation_failed",
    );
    const other = f.request({ card: 2 });
    rejected(
      f.withdraw({ decision_id: q.id, reason: "x", superseded_by: other.id }),
      "validation_failed",
    );
    const dead = f.request();
    f.commit(f.withdraw({ decision_id: dead.id, reason: "不用了" }));
    rejected(
      f.withdraw({ decision_id: q.id, reason: "x", superseded_by: dead.id }),
      "illegal_transition",
    );
    rejected(
      f.withdraw({
        decision_id: q.id,
        reason: "x",
        superseded_by: id("decision", 999),
      }),
      "not_found",
    );
    rejected(
      f.withdraw({ decision_id: id("decision", 999), reason: "x" }),
      "not_found",
    );
    expect(f.state.decisions.find((d) => d.id === q.id)?.status).toBe("open");
  });

  test("only the standing PM may use it: work-item PM, other roles, host_ops and the human are refused", () => {
    const f = setup();
    const q = f.request();
    const p = { decision_id: q.id, reason: "不需要" };
    // Work-item PM (A-3), coder (A-1), reviewer (A-2), even with the tool granted.
    for (const who of [actor(3, "pm"), actor(1), actor(2, "reviewer")])
      rejected(f.withdraw(p, who), "forbidden_tool");
    rejected(f.withdraw(p, human), "forbidden_tool");
    const withOps = withStandingHostOps(f.state);
    rejected(
      withdrawDecision(withOps, actor(11, "host_ops"), p, ports()),
      "forbidden_tool",
    );
    expect(f.state.decisions.find((d) => d.id === q.id)?.status).toBe("open");
  });

  test("the tool is standing-only: no work-item role or token scope carries it", () => {
    expect(ROLE_TOOL_ALLOWLISTS.produce).not.toContain("withdraw_decision");
    expect(ROLE_TOOL_ALLOWLISTS.verify).not.toContain("withdraw_decision");
    expect(ROLE_TOOL_ALLOWLISTS.standing).toContain("withdraw_decision");
    for (const mode of ["office", "ops"] as const)
      expect(standingTools(role("pm").allowed_tools, mode)).toContain(
        "withdraw_decision",
      );
    expect(holdsStandingOnlyTools({ scope: "work_item", role_id: "pm" })).toBe(
      false,
    );
  });
});
