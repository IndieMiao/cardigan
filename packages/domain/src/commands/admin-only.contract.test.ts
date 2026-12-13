import { describe, expect, test } from "vitest";
import {
  type Actor,
  type Assignment,
  type CommandEffect,
  type CommandState,
  cancelHumanAction,
  canMarkCardDone,
  completeHumanAction,
  type Decision,
  decisionAdminOnlyReason,
  type HumanAction,
  humanActionAdminOnlyReason,
  humanEvidenceFor,
  humanMayHandle,
  markCardDone,
  markNoticesRead,
  mergeAdminOnlyReason,
  mergePlan,
  notices,
  type Result,
  recordDecision,
  requestDecision,
  setHumanActionMergeBlocking,
  standingTools,
  triageHumanAction,
  updateCard,
} from "../index.js";
import { mergeFixture } from "./merge/test-fixtures.js";
import {
  apply,
  assignment,
  fixture,
  human,
  id,
  personAs,
  ports,
  role,
  value,
} from "./test-fixtures.js";

/**
 * C-988 (ADR 0013 §7.2, plan appendix A H rows and C.1 "按 adminOnlyReason"):
 * a member handles ordinary decisions, actions and merge confirmations; the
 * five categories, sensitive cards, owner-only decisions, credential or
 * account prerequisites and five-category merges stay with the administrator;
 * an observer handles nothing.
 */
const owner = personAs("owner");
const member = personAs("member");
const observer = personAs("observer");
const io = ports();
const error = (r: Result<unknown>) => (r.ok ? undefined : r.error);
const card1 = id("card", 1);

function office(state: CommandState, withOps = true) {
  const { work_item_id: _w, ...base } = assignment(5, "pm");
  const a: Assignment = {
    ...base,
    scope: "standing",
    standing_mode: "office",
  };
  const ops: Assignment = {
    ...base,
    id: id("assignment", 4),
    scope: "standing",
    standing_mode: "ops",
  };
  const actorOf = (x: Assignment): Actor => ({
    kind: "assignment",
    project_id: human.project_id,
    assignment_id: x.id,
    ...role("pm"),
    allowed_tools: standingTools(
      role("pm").allowed_tools,
      x.standing_mode ?? "ops",
    ),
  });
  return {
    state: {
      ...state,
      assignments: [
        ...state.assignments.filter((x) => x.id !== a.id && x.id !== ops.id),
        a,
        withOps ? ops : { ...ops, status: "released" as const },
      ],
    },
    office: actorOf(a),
    ops: actorOf(ops),
  };
}

function commit<T>(state: CommandState, r: Result<CommandEffect<T>>) {
  return apply(state, value(r));
}

/** An open question for the person on card 1, then `patch` applied to it. */
function withQuestion(patch: Partial<Decision> = {}, withOps = true) {
  const o = office(fixture(), withOps);
  let state = commit(
    o.state,
    requestDecision(
      o.state,
      o.office,
      {
        card_id: card1,
        kind: "choose",
        category: "general",
        question: "拆卡还是并入？",
        context: "补充的三项",
        options: [
          { key: "split", description: "拆成后续卡", impact: "本卡不变" },
          { key: "merge_in", description: "并入本卡", impact: "范围扩大" },
        ],
        recommended: "split",
        affected_cards: [card1],
        affected_work_items: [],
        blocking: false,
        decider: "human",
        plain_summary: {
          changed: "补充三项",
          impact: "范围可能扩大",
          risk: "无",
        },
      },
      io,
    ),
  );
  const q = state.decisions.at(-1) as Decision;
  state = {
    ...state,
    decisions: state.decisions.map((x) =>
      x.id === q.id ? ({ ...x, ...patch } as Decision) : x,
    ),
  };
  return { ...o, state, q: { ...q, ...patch } as Decision };
}

const answer = (state: CommandState, who: Actor, q: Decision) =>
  recordDecision(
    state,
    who,
    { decision_id: q.id, option: "split", rationale: "拆", raw_quote: "拆" },
    io,
  );

const sensitive = (state: CommandState, n = 1): CommandState => ({
  ...state,
  cards: state.cards.map((c) =>
    c.id === id("card", n) ? { ...c, sensitive: true } : c,
  ),
});

function withAction(patch: Partial<HumanAction> = {}, base = fixture()) {
  const action: HumanAction = {
    id: id("human_action", 1),
    key: id("human_action", 1),
    card_id: card1,
    requested_by: "human:M-1",
    category: "general",
    instructions: "去后台开一下开关",
    why_human: "需要人操作",
    expected_return: "已开",
    blocked_work_items: [],
    status: "open",
    triage: "human",
    ...patch,
  };
  return { ...base, human_actions: [action] } satisfies CommandState;
}

describe("adminOnlyReason (ADR 0013 §7.2)", () => {
  test("decisions: five categories, owner_required, sensitive cards, five-category merges", () => {
    const { state, q } = withQuestion();
    expect(decisionAdminOnlyReason(state, q)).toBeUndefined();
    for (const category of [
      "spending",
      "account",
      "credential",
      "data_deletion",
      "publish",
    ] as const)
      expect(decisionAdminOnlyReason(state, { ...q, category })).toBe(
        "high_risk_category",
      );
    expect(
      decisionAdminOnlyReason(state, { ...q, category: "permission" }),
    ).toBeUndefined();
    expect(
      decisionAdminOnlyReason(state, {
        ...q,
        owner_required: { reason: "r", basis: "b" } as never,
      }),
    ).toBe("owner_required");
    expect(decisionAdminOnlyReason(sensitive(state), q)).toBe("sensitive_card");
    // An affected card being sensitive is enough.
    expect(
      decisionAdminOnlyReason(sensitive(state, 2), {
        ...q,
        affected_cards: [card1, id("card", 2)],
      }),
    ).toBe("sensitive_card");
    // A merge confirmation of a card that carries a five-category decision.
    const merge = { ...q, trigger: "merge_confirmation" as const };
    expect(decisionAdminOnlyReason(state, merge)).toBeUndefined();
    const risky = {
      ...state,
      decisions: state.decisions.map((x) =>
        x.id === q.id ? { ...x, category: "spending" as const } : x,
      ),
    };
    expect(mergeAdminOnlyReason(risky, card1)).toBe("high_risk_merge");
    expect(
      decisionAdminOnlyReason(risky, {
        ...merge,
        category: "general",
      }),
    ).toBe("high_risk_merge");
    expect(mergeAdminOnlyReason(sensitive(state), card1)).toBe(
      "sensitive_card",
    );
  });

  test("human actions: five categories, credential or account prerequisite, sensitive card", () => {
    const state = withAction();
    const [action] = state.human_actions as HumanAction[];
    if (!action) throw new Error("no action");
    expect(humanActionAdminOnlyReason(state, action)).toBeUndefined();
    // Blocking alone is not administrator-only.
    expect(
      humanActionAdminOnlyReason(state, {
        ...action,
        blocked_work_items: [id("work_item", 1)],
      } as HumanAction),
    ).toBeUndefined();
    expect(
      humanActionAdminOnlyReason(state, { ...action, category: "publish" }),
    ).toBe("high_risk_category");
    expect(
      humanActionAdminOnlyReason(state, {
        ...action,
        prerequisite: "external_account",
      }),
    ).toBe("credential_prerequisite");
    expect(humanActionAdminOnlyReason(sensitive(state), action)).toBe(
      "sensitive_card",
    );
  });

  test("humanMayHandle: owner everything, member only ordinary, observer nothing", () => {
    expect(humanMayHandle(owner, undefined)).toBe(true);
    expect(humanMayHandle(owner, "sensitive_card")).toBe(true);
    expect(humanMayHandle(member, undefined)).toBe(true);
    for (const reason of [
      "high_risk_category",
      "sensitive_card",
      "owner_required",
      "credential_prerequisite",
      "high_risk_merge",
    ] as const)
      expect(humanMayHandle(member, reason)).toBe(false);
    expect(humanMayHandle(observer, undefined)).toBe(false);
    // Agents are graded by their tools and roles, not here.
    expect(humanMayHandle(office(fixture()).office, "sensitive_card")).toBe(
      true,
    );
  });
});

describe("record_decision (plan appendix A, coordination.ts H rows)", () => {
  test("a member answers an ordinary question; the owner too; an observer never", () => {
    const { state, q } = withQuestion();
    expect(answer(state, member, q).ok).toBe(true);
    expect(answer(state, owner, q).ok).toBe(true);
    expect(error(answer(state, observer, q))).toMatchObject({
      code: "unauthorized",
    });
  });

  test.each([
    ["a five-category question", { category: "spending" as const }],
    [
      "an owner-only question",
      { owner_required: { reason: "所有者亲自", basis: "验收" } as never },
    ],
  ])("%s is the administrator's", (_label, patch) => {
    const { state, q } = withQuestion(patch);
    expect(error(answer(state, member, q))).toMatchObject({
      code: "unauthorized",
    });
    expect(answer(state, owner, q).ok).toBe(true);
  });

  test("a question on a sensitive card is the administrator's", () => {
    const { state, q } = withQuestion();
    const s = sensitive(state);
    expect(error(answer(s, member, q))).toMatchObject({
      code: "unauthorized",
      message: "敏感卡上的事项只能由管理员处理",
    });
    expect(answer(s, owner, q).ok).toBe(true);
  });

  test("a question named to a member: that member or the administrator", () => {
    const { state, q } = withQuestion({ decider: "human:M-4" as never });
    expect(error(answer(state, member, q))).toMatchObject({
      code: "unauthorized",
      message: "这条拍板已指名给其他成员",
    });
    expect(answer(state, owner, q).ok).toBe(true);
    const mine = withQuestion({ decider: "human:M-2" as never });
    expect(answer(mine.state, member, mine.q).ok).toBe(true);
  });

  test("a member may choose 其他 on an ordinary question", () => {
    const { state, q } = withQuestion();
    const r = recordDecision(
      state,
      member,
      {
        decision_id: q.id,
        option: "_other",
        rationale: "先放一放",
        raw_quote: "先放一放，下周再看",
      },
      io,
    );
    expect(r.ok).toBe(true);
  });

  test("forced merge and category delegation stay with the administrator (A rows)", () => {
    const { state, q } = withQuestion();
    expect(
      error(
        recordDecision(
          state,
          member,
          {
            decision_id: q.id,
            option: "split",
            rationale: "拆",
            raw_quote: "拆",
            merge_override_reason: "急着上线需要强行合并",
          },
          io,
        ),
      ),
    ).toMatchObject({ code: "forbidden_tool" });
  });
});

describe("PM Office transcription (plan appendix C.1, last row)", () => {
  test("a member's comment carries an ordinary answer, not an administrator-only one", async () => {
    const { postComment } = await import("../index.js");
    const ask = withQuestion({}, false);
    let state = ask.state;
    const said = (who: Actor) => {
      const r = postComment(
        state,
        who,
        {
          card_id: card1,
          body: `${ask.q.id} 选 split`,
          mentions: [],
          refs: [{ kind: "decision", id: ask.q.id }],
        },
        io,
      );
      const effect = value(r);
      state = apply(state, effect);
      return effect.data as { id: string; author: string };
    };
    const transcribe = (s: CommandState, entry: string) =>
      recordDecision(
        s,
        ask.office,
        {
          decision_id: ask.q.id,
          option: "split",
          rationale: "人在卡上答复",
          raw_quote: "x",
          source_entry: entry as never,
        },
        io,
      );
    const entry = said(member);
    expect(transcribe(state, entry.id).ok).toBe(true);
    expect(error(transcribe(sensitive(state), entry.id))?.message).toContain(
      "管理员本人",
    );
  });
});

describe("human actions (plan appendix A, H rows)", () => {
  const complete = (s: CommandState, who: Actor) =>
    completeHumanAction(
      s,
      who,
      { human_action_id: id("human_action", 1), text: "已开" },
      io,
    );
  const cancel = (s: CommandState, who: Actor) =>
    cancelHumanAction(
      s,
      who,
      { human_action_id: id("human_action", 1), reason: "不再需要" },
      io,
    );
  // A PM-triaged action that the person closes as done.
  const triage = (s: CommandState, who: Actor, disposition = "done") =>
    triageHumanAction(
      {
        ...s,
        human_actions: s.human_actions.map((h) => ({
          ...h,
          triage: "pm_ops" as const,
        })),
      },
      who,
      {
        human_action_id: id("human_action", 1),
        disposition: disposition as "done",
        rationale: "已核对",
      },
      io,
    );

  test("a member completes, closes and triages an ordinary action, blocking ones included", () => {
    for (const s of [
      withAction(),
      withAction({ blocked_work_items: [id("work_item", 1)] }),
    ]) {
      expect(complete(s, member).ok).toBe(true);
      expect(cancel(s, member).ok).toBe(true);
      expect(triage(s, member).ok).toBe(true);
    }
  });

  test.each([
    ["a five-category action", withAction({ category: "credential" })],
    [
      "an action with an account prerequisite",
      withAction({ prerequisite: "external_account", blocks_merge: true }),
    ],
    ["an action on a sensitive card", sensitive(withAction())],
  ])("%s is the administrator's", (_label, s) => {
    for (const run of [complete, cancel, triage]) {
      expect(error(run(s, member))).toMatchObject({ code: "unauthorized" });
      expect(error(run(s, observer))).toMatchObject({ code: "unauthorized" });
    }
    expect(complete(s, owner).ok).toBe(true);
    expect(cancel(s, owner).ok).toBe(true);
  });

  test("an observer handles no action", () => {
    const s = withAction();
    for (const run of [complete, cancel, triage])
      expect(error(run(s, observer))).toMatchObject({ code: "unauthorized" });
  });

  test("only the administrator hands an action to the host or sets a prerequisite", () => {
    const s = withAction();
    expect(error(triage(s, member, "host"))).toMatchObject({
      code: "unauthorized",
    });
    expect(
      error(
        setHumanActionMergeBlocking(
          s,
          member,
          {
            human_action_id: id("human_action", 1),
            blocks_merge: true,
            prerequisite: "credential",
            reason: "要凭据",
          },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
    expect(
      setHumanActionMergeBlocking(
        s,
        owner,
        {
          human_action_id: id("human_action", 1),
          blocks_merge: true,
          prerequisite: "credential",
          reason: "要凭据",
        },
        io,
      ).ok,
    ).toBe(true);
  });

  test("C.1: PM Ops lifts a hold on a member's answer only without a prerequisite", () => {
    const ask = withQuestion();
    const answered = commit(ask.state, answer(ask.state, member, ask.q));
    const lift = (s: CommandState) =>
      setHumanActionMergeBlocking(
        s,
        ask.ops,
        {
          human_action_id: id("human_action", 1),
          blocks_merge: false,
          reason: "按拍板改为合并后跟进",
          decision_id: ask.q.id,
        },
        io,
      );
    // A legacy hold without a prerequisite: the member's answer counts.
    const legacy = withAction({ blocks_merge: true }, answered);
    expect(error(lift(legacy))?.message ?? "").not.toContain("不是");
    // A credential prerequisite needs the administrator's answer.
    const credential = withAction(
      { blocks_merge: true, prerequisite: "credential" },
      answered,
    );
    expect(error(lift(credential))?.message).toContain("不是管理员");
  });
});

describe("cards (plan appendix A, H rows: mark done, pre-merge checks, classification)", () => {
  test("canMarkCardDone grades by the card's reason", () => {
    expect(canMarkCardDone(member)).toBe(true);
    expect(canMarkCardDone(member, "sensitive_card")).toBe(false);
    expect(canMarkCardDone(owner, "sensitive_card")).toBe(true);
    expect(canMarkCardDone(observer)).toBe(false);
  });

  test("marking a sensitive card done is the administrator's", () => {
    const s = sensitive(fixture());
    const done = (st: CommandState, who: Actor) =>
      markCardDone(st, who, { card_id: card1, result: "完成" }, io);
    expect(error(done(s, member))).toMatchObject({
      code: "unauthorized",
      message: "敏感卡上的事项只能由管理员处理",
    });
    // On an ordinary card the member passes the person check (the template
    // decides the rest).
    expect(error(done(fixture(), member))?.code).not.toBe("unauthorized");
  });

  test("pre-merge check conclusions on a sensitive card are the administrator's", () => {
    const check = (st: CommandState, who: Actor) =>
      updateCard(
        st,
        who,
        {
          card_id: card1,
          pre_merge_check: { label: "看过页面", status: "passed" },
        },
        io,
      );
    expect(error(check(sensitive(fixture()), member))).toMatchObject({
      code: "forbidden_tool",
    });
    expect(error(check(fixture(), member))?.code).not.toBe("forbidden_tool");
    expect(error(check(sensitive(fixture()), owner))?.code).not.toBe(
      "forbidden_tool",
    );
  });

  test("merge classification on a sensitive card is the administrator's", () => {
    const classify = (st: CommandState, who: Actor) =>
      updateCard(
        st,
        who,
        { card_id: card1, merge_classification: {} as never },
        io,
      );
    expect(error(classify(sensitive(fixture()), member))).toMatchObject({
      code: "unauthorized",
    });
    // Ordinary card: the member passes the person checks and fails on input.
    expect(error(classify(fixture(), member))).toMatchObject({
      code: "validation_failed",
    });
    expect(error(classify(fixture(), observer))).toMatchObject({
      code: "unauthorized",
    });
  });
});

describe("evidence (plan appendix C.1, 按 adminOnlyReason rows)", () => {
  test("humanEvidenceFor: any person for ordinary items, the administrator otherwise", () => {
    const { state } = withQuestion();
    expect(humanEvidenceFor(state, "human:M-2", undefined)).toBe(true);
    expect(humanEvidenceFor(state, "human:M-1", undefined)).toBe(true);
    expect(humanEvidenceFor(state, "human", undefined)).toBe(true);
    expect(humanEvidenceFor(state, "assignment:A-1", undefined)).toBe(false);
    expect(humanEvidenceFor(state, "system", undefined)).toBe(false);
    expect(humanEvidenceFor(state, "human:M-2", "high_risk_merge")).toBe(false);
    expect(humanEvidenceFor(state, "human:M-1", "high_risk_merge")).toBe(true);
    expect(humanEvidenceFor(state, "human", "sensitive_card")).toBe(true);
  });
});

describe("notices read per member (ADR 0013 §8)", () => {
  test("each member has their own read marks; legacy marks are the owner's", () => {
    let state = fixture();
    state = commit(
      state,
      updateCard(
        state,
        owner,
        { card_id: card1, hold: { reason: "等", resume_condition: "好了" } },
        io,
      ),
    );
    const [notice] = notices(state);
    if (!notice) throw new Error("no notice");
    expect(notice.read).toBe(false);
    state = commit(
      state,
      markNoticesRead(state, member, { notice_ids: [notice.id] }, io),
    );
    expect(notices(state, "M-2" as never)[0]?.read).toBe(true);
    expect(notices(state, "M-1" as never)[0]?.read).toBe(false);
    // Without a reader: the administrator's view.
    expect(notices(state)[0]?.read).toBe(false);
    // The owner marks theirs separately.
    state = commit(
      state,
      markNoticesRead(state, owner, { notice_ids: [notice.id] }, io),
    );
    expect(notices(state)[0]?.read).toBe(true);
    // A mark from before members (no member on the actor) is the owner's.
    const legacy: CommandState = {
      ...state,
      events: state.events.map((e) =>
        e.type === "notices_read"
          ? {
              ...e,
              actor: { kind: "human", project_id: e.actor.project_id } as never,
            }
          : e,
      ),
    };
    expect(notices(legacy)[0]?.read).toBe(true);
    expect(notices(legacy, "M-2" as never)[0]?.read).toBe(false);
  });
});

describe("merge confirmations (plan appendix C.1, merge.ts answeredByHuman)", () => {
  const confirm = (
    f: Awaited<ReturnType<typeof mergeFixture>>,
    who: Actor,
    state = f.state,
  ) => {
    const q = state.decisions.at(-1);
    if (!q) throw new Error("Missing confirmation");
    return recordDecision(
      state,
      who,
      {
        decision_id: q.id,
        option: "merge",
        rationale: "可以",
        raw_quote: "合并",
      },
      f.io,
    );
  };

  test("a member confirms an ordinary merge and it counts", async () => {
    const f = mergeFixture();
    await f.accept();
    f.commit(confirm(f, member));
    expect(f.state.decisions.at(-1)?.resolution?.resolved_by).toBe("human:M-2");
    expect(mergePlan(f.state, f.card.id).ok).toBe(true);
    // Flagged sensitive afterwards, the member's confirmation no longer counts.
    expect(
      mergePlan(
        {
          ...f.state,
          cards: f.state.cards.map((c) =>
            c.id === f.card.id ? { ...c, sensitive: true } : c,
          ),
        },
        f.card.id,
      ).ok,
    ).toBe(false);
  });

  test("a sensitive card's merge is confirmed by the administrator only", async () => {
    const f = mergeFixture();
    await f.accept();
    const state = {
      ...f.state,
      cards: f.state.cards.map((c) =>
        c.id === f.card.id ? { ...c, sensitive: true } : c,
      ),
    };
    expect(error(confirm(f, member, state))).toMatchObject({
      code: "unauthorized",
    });
    expect(error(confirm(f, observer, state))).toMatchObject({
      code: "unauthorized",
    });
    expect(confirm(f, owner, state).ok).toBe(true);
  });
});
