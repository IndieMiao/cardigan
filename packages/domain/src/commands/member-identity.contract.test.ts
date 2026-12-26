import { describe, expect, test } from "vitest";
import {
  type Actor,
  type Assignment,
  adminAuthored,
  adminEventActor,
  attempt,
  authorView,
  CommandDraft,
  type CommandName,
  type CommandState,
  command,
  completeHumanAction,
  type Decision,
  editComment,
  type HumanAction,
  humanCommandTier,
  isHumanAuthor,
  issueInstruction,
  markNoticesRead,
  mergeUnrelatedConfirmed,
  postComment,
  type Result,
  recordDecision,
  requestDecision,
  resolveDelegatedDecision,
  setCardSensitive,
  setMergeWindow,
  standingTools,
  triageHumanAction,
  updateCard,
  windowYieldsToHold,
} from "../index.js";
import { personallyResolved } from "./human-decided-merge.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  fixtureMembers,
  human,
  id,
  personAs,
  ports,
  role,
  value,
} from "./test-fixtures.js";

/**
 * C-987 (ADR 0013 §3.3, §5, §7): a person's commands carry the member and
 * the project role; the tier table, the administrator-only branches inside
 * member-level commands and the evidence that authorizes administrator-only
 * matters all follow it.
 */
const member = personAs("member");
const observer = personAs("observer");
const error = (r: Result<unknown>) => (r.ok ? undefined : r.error);
const io = ports();

/** `withOps=false`: no PM Ops, so a question for the person stays with them. */
function setup(withOps = true) {
  let state = fixture();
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
      withOps ? ops : { ...ops, status: "released" },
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
  const f = {
    get state() {
      return state;
    },
    set state(next: CommandState) {
      state = next;
    },
    office: identity(office),
    ops: identity(ops),
    commit<T>(result: Result<import("../index.js").CommandEffect<T>>) {
      const effect = value(result);
      state = apply(state, effect);
      return effect.data;
    },
    /** A question for the person on card 1 (Office-raised ones stay with the person). */
    ask(decider: Decision["decider"] = "human", card = 1): Decision {
      return f.commit(
        requestDecision(
          state,
          decider === "human" ? f.office : actor(),
          {
            card_id: id("card", card),
            kind: "choose",
            category: "general",
            question: "拆卡还是并入？",
            context: "补充的三项",
            options: [
              { key: "split", description: "拆成后续卡", impact: "本卡不变" },
              {
                key: "merge_in",
                description: "并入本卡",
                impact: "范围扩大",
              },
            ],
            recommended: "split",
            affected_cards: [id("card", card)],
            affected_work_items: [],
            blocking: false,
            decider,
            plain_summary: {
              changed: "补充三项",
              impact: "范围可能扩大",
              risk: "无",
            },
          },
          io,
        ),
      ) as Decision;
    },
    say(
      body: string,
      by: Actor = human,
      extra: Partial<
        Pick<
          import("../index.js").TimelineEntry,
          "refs" | "reply_to" | "supersedes"
        >
      > & { card?: number } = {},
    ) {
      const { card = 1, ...rest } = extra;
      const entry = f.commit(
        postComment(
          state,
          by,
          { card_id: id("card", card), body, mentions: [], ...rest },
          io,
        ),
      );
      if (!entry) throw new Error("no comment");
      return entry;
    },
    transcribe(q: Decision, source_entry?: string, option = "split") {
      return recordDecision(
        state,
        f.office,
        {
          decision_id: q.id,
          option,
          rationale: "人在卡上答复",
          raw_quote: "Office 自己写的话",
          ...(source_entry === undefined
            ? {}
            : { source_entry: source_entry as never }),
        },
        io,
      );
    },
  };
  return f;
}

describe("identity in commands and records", () => {
  test("a person's comment is written as human:M-n with the member on the event", () => {
    const f = setup();
    const effect = value(
      postComment(
        f.state,
        member,
        { card_id: id("card", 1), body: "看过了", mentions: [] },
        io,
      ),
    );
    expect(effect.timeline[0]?.author).toBe("human:M-2");
    expect(effect.events[0]?.actor).toEqual({
      kind: "human",
      project_id: human.project_id,
      member_id: "M-2",
      project_role: "member",
      via: "web",
    });
    expect(isHumanAuthor(effect.timeline[0]?.author)).toBe(true);
  });

  test("a person without a member, a deactivated member or an inflated role is refused", () => {
    const f = setup();
    const bare = { kind: "human", project_id: human.project_id } as Actor;
    const comment = (who: Actor, state = f.state) =>
      postComment(
        state,
        who,
        { card_id: id("card", 1), body: "x", mentions: [] },
        io,
      );
    expect(error(comment(bare))).toMatchObject({ code: "unauthorized" });
    const inactive = {
      ...f.state,
      members: fixtureMembers().map((m) =>
        m.id === "M-2" ? { ...m, status: "inactive" as const } : m,
      ),
    };
    expect(error(comment(member, inactive))).toMatchObject({
      code: "unauthorized",
    });
    // A member cannot be presented as the administrator or above its role.
    expect(
      error(comment({ ...member, project_role: "owner" } as Actor)),
    ).toMatchObject({ code: "unauthorized" });
    expect(
      error(comment({ ...observer, project_role: "member" } as Actor)),
    ).toMatchObject({ code: "unauthorized" });
  });

  test("no command adds a bare human author; stored legacy ones may stay", () => {
    const f = setup();
    const card = f.state.cards[0];
    if (!card) throw new Error("no card");
    const legacyHold = {
      reason: "旧暂停",
      resume_condition: "人恢复",
      set_by: "human" as const,
      set_at: "2025-01-01T00:00:00.000Z",
    };
    const bareEntry = command(f.state, human, "post_comment", io, (d) =>
      d.emit("comment_posted", card.id, null, {
        type: "comment",
        body: "x",
        author: "human" as never,
      }),
    );
    expect(error(bareEntry)).toMatchObject({ code: "invariant_violation" });
    const bareHold = command(f.state, human, "update_card", io, (d) =>
      d.put("cards", { ...card, hold: legacyHold }),
    );
    expect(error(bareHold)).toMatchObject({ code: "invariant_violation" });
    const held = {
      ...f.state,
      cards: f.state.cards.map((c) =>
        c.id === card.id ? { ...c, hold: legacyHold } : c,
      ),
    };
    const kept = command(held, human, "update_card", io, (d) =>
      d.put("cards", { ...d.card(card.id), title: "改标题" }),
    );
    expect(kept.ok).toBe(true);
  });

  test("history keeps showing the legacy owner; members show themselves", () => {
    const members = fixtureMembers();
    const state = { assignments: [], employees: [], members };
    expect(authorView(state, "human").member?.id).toBe("M-1");
    expect(authorView(state, "human:M-2")).toMatchObject({
      member: { id: "M-2", name: "成员甲" },
      author_display: "成员甲",
    });
    // The owner recorded at migration, even if another member is owner now.
    const legacy = { ...state, legacy_human_member_id: "M-3" as never };
    expect(authorView(legacy, "human").member?.id).toBe("M-3");
    const gone = { ...state, legacy_human_member_id: "M-9" as never };
    expect(authorView(gone, "human")).toMatchObject({
      member: null,
      author_display: "所有者",
    });
    expect(authorView(state, "human:M-9")).toMatchObject({
      member: null,
      author_display: "成员",
    });
  });
});

describe("tier table (ADR 0013 §7.1)", () => {
  const draft = (who: Actor, tool: CommandName) =>
    attempt(() => new CommandDraft(fixture(), who, tool));
  const memberTools = Object.entries(humanCommandTier)
    .filter(([, tier]) => tier === "member")
    .map(([tool]) => tool as CommandName);
  const observerTools = Object.entries(humanCommandTier)
    .filter(([, tier]) => tier === "observer")
    .map(([tool]) => tool as CommandName);
  const adminOnly: CommandName[] = [
    "set_project_preferences",
    "set_card_sensitive",
    "supersede_card",
    "set_experiment_abandoned",
    "upgrade_card_flow",
    "manage_templates",
    "manage_machines",
    "assign",
    "release_assignment",
    "stop_assignment",
    "replace_primary_work_item",
    "replace_verification_work_item",
    "create_work_item",
    "update_work_item",
    "set_merge_window",
    "set_merge_solo",
    "accept_merge_push_hold",
    "recheck_merge",
    "control_deployment",
    "create_host_ops_assignment",
    "rotate_standing_pm",
    "pause_standing_assignment",
    "request_distillation",
    "decide_distillation",
    "withdraw_decision",
    "watch_card",
    "write_release_note",
  ];

  test.each(adminOnly)("%s is the administrator's only", (tool) => {
    expect(humanCommandTier[tool]).toBeUndefined();
    expect(error(draft(member, tool))).toMatchObject({
      code: "unauthorized",
      message: "这项操作仅限管理员",
    });
    expect(error(draft(observer, tool))).toMatchObject({
      code: "unauthorized",
    });
  });

  test.each(memberTools)(
    "%s: a member passes the tier, an observer does not",
    (tool) => {
      // C-988: cancel_human_action is graded by adminOnlyReason inside.
      expect(draft(member, tool).ok).toBe(true);
      expect(error(draft(observer, tool))).toMatchObject({
        code: "unauthorized",
        message: "观察者只能查看，不能执行这项操作",
      });
    },
  );

  test.each(observerTools)("%s: any role with access passes", (tool) => {
    expect(draft(observer, tool).ok).toBe(true);
    expect(draft(member, tool).ok).toBe(true);
  });

  test("the member list matches ADR 0013 §7.1", () => {
    expect(memberTools.sort()).toEqual(
      [
        "post_comment",
        "create_card",
        "update_card",
        "confirm_story_proposal",
        "record_decision",
        "request_human_action",
        "cancel_human_action",
        "triage_human_action",
        "upload_attachment",
        "request_delivery_rework",
        "request_merge",
        "mark_card_done",
        "issue_instruction",
        "edit_comment",
      ].sort(),
    );
  });

  test("a member-level command runs end to end for a member", () => {
    const f = setup();
    const issued = value(
      issueInstruction(
        f.state,
        member,
        {
          card_id: id("card", 1),
          work_item_id: id("work_item", 1),
          body: "先看测试",
        },
        io,
      ),
    );
    expect(issued.timeline[0]).toMatchObject({
      type: "instruction",
      author: "human:M-2",
    });
    expect(
      error(
        issueInstruction(
          f.state,
          observer,
          {
            card_id: id("card", 1),
            work_item_id: id("work_item", 1),
            body: "先看测试",
          },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
    // Observer-level: only the read state; a missing notice is not found.
    expect(
      error(markNoticesRead(f.state, observer, { notice_ids: ["n-1"] }, io)),
    ).toMatchObject({ code: "not_found" });
  });
});

describe("administrator-only branches inside member-level commands (plan §2.2 step 7)", () => {
  test("update_card: content edits pass; status, flags, holds and the rest do not", () => {
    const f = setup();
    const card = id("card", 1);
    expect(
      updateCard(f.state, member, { card_id: card, title: "新标题" }, io).ok,
    ).toBe(true);
    for (const change of [
      { status: "cancelled" as const },
      { high_risk: true },
      { risk_tags: [] },
      {
        hold: { reason: "等一下", resume_condition: "人恢复" },
      },
      { depends_on_cards: [id("card", 2)] },
    ])
      expect(
        error(updateCard(f.state, member, { card_id: card, ...change }, io)),
      ).toMatchObject({ code: "unauthorized" });
    expect(
      updateCard(f.state, human, { card_id: card, high_risk: true }, io).ok,
    ).toBe(true);
    expect(
      error(
        setCardSensitive(
          f.state,
          member,
          { card_id: card, sensitive: true },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
    expect(
      error(
        setMergeWindow(
          f.state,
          member,
          { card_id: card, open: false, reason: "排队" },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
  });

  const hostAction = (state: CommandState): CommandState => ({
    ...state,
    human_actions: [
      {
        id: id("human_action", 1),
        key: id("human_action", 1),
        card_id: id("card", 1),
        requested_by: "human:M-1",
        category: "general",
        instructions: "读主机证据",
        why_human: "主机权限",
        expected_return: "证据",
        blocked_work_items: [],
        status: "open",
        triage: "host",
      } satisfies HumanAction,
    ],
  });

  test("post_comment: only the administrator (or the executor) reports a host action's result", () => {
    const f = setup();
    const state = hostAction(f.state);
    const report = (who: Actor) =>
      postComment(
        state,
        who,
        {
          card_id: id("card", 1),
          body: "结果：已核对",
          mentions: [],
          host_report_for: id("human_action", 1),
        },
        io,
      );
    expect(error(report(member))).toMatchObject({ code: "unauthorized" });
    expect(report(human).ok).toBe(true);
  });

  test("human actions: operator completion, remote exit and host diagnostics stay with the administrator", () => {
    const f = setup();
    const state = hostAction(f.state);
    const complete = (who: Actor, extra: { as_operator?: true } = {}) =>
      completeHumanAction(
        state,
        who,
        { human_action_id: id("human_action", 1), text: "完成", ...extra },
        io,
      );
    expect(error(complete(member, { as_operator: true }))).toMatchObject({
      code: "validation_failed",
    });
    // The administrator through the Workbench is not the local operator.
    expect(
      error(complete({ ...human, via: "web" } as Actor, { as_operator: true })),
    ).toMatchObject({ code: "validation_failed" });
    const triage = (who: Actor) =>
      triageHumanAction(
        state,
        who,
        {
          human_action_id: id("human_action", 1),
          disposition: "host",
          rationale: "交主机",
          host_diagnostic: true,
        } as never,
        io,
      );
    // C-988: handing an action to the host is the administrator's.
    expect(error(triage(member))).toMatchObject({
      code: "unauthorized",
      message: "改为主机交接、设置凭据或外部账号前置仅限管理员",
    });
  });

  test("a sensitive card's action is the administrator's to complete", () => {
    const f = setup();
    const base = hostAction(f.state);
    const state: CommandState = {
      ...base,
      cards: base.cards.map((c) =>
        c.id === id("card", 1) ? { ...c, sensitive: true } : c,
      ),
      human_actions: base.human_actions.map((h) => ({
        ...h,
        triage: "human" as const,
      })),
    };
    expect(
      error(
        completeHumanAction(
          state,
          member,
          { human_action_id: id("human_action", 1), text: "完成" },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
  });

  test("edit_comment: a member edits only their own comment; a legacy human comment is the owner's", () => {
    const f = setup();
    const mine = f.say("成员的话", member);
    const owners = f.say("管理员的话", human);
    const edit = (who: Actor, entry: string, state = f.state) =>
      editComment(
        state,
        who,
        { card_id: id("card", 1), entry_id: entry as never, body: "改过" },
        io,
      );
    expect(edit(member, mine.id).ok).toBe(true);
    expect(error(edit(member, owners.id))).toMatchObject({
      code: "unauthorized",
    });
    expect(error(edit(human, mine.id))).toMatchObject({ code: "unauthorized" });
    expect(error(edit(observer, mine.id))).toMatchObject({
      code: "unauthorized",
    });
    // A comment stored before C-987 (bare `human`) was the owner's.
    const legacy = {
      ...f.state,
      timeline: f.state.timeline.map((e) =>
        e.id === owners.id ? { ...e, author: "human" as const } : e,
      ),
    };
    const edited = edit(human, owners.id, legacy);
    expect(edited.ok).toBe(true);
    expect(error(edit(member, owners.id, legacy))).toMatchObject({
      code: "unauthorized",
    });
    if (edited.ok)
      expect(edited.value.timeline[0]).toMatchObject({
        author: "human",
        edited: { by: "human:M-1" },
      });
  });

  test("record_decision: a member answers an ordinary question (C-988), an observer does not", () => {
    const f = setup(false);
    const q = f.ask();
    const before = f.state;
    f.commit(
      recordDecision(
        before,
        member,
        {
          decision_id: q.id,
          option: "split",
          rationale: "拆",
          raw_quote: "拆",
        },
        io,
      ),
    );
    expect(
      f.state.decisions.find((x) => x.id === q.id)?.resolution?.resolved_by,
    ).toBe("human:M-2");
    f.state = before;
    expect(
      error(
        recordDecision(
          f.state,
          observer,
          {
            decision_id: q.id,
            option: "split",
            rationale: "拆",
            raw_quote: "拆",
          },
          io,
        ),
      ),
    ).toMatchObject({ code: "unauthorized" });
    expect(
      recordDecision(
        f.state,
        human,
        {
          decision_id: q.id,
          option: "split",
          rationale: "拆",
          raw_quote: "拆",
        },
        io,
      ).ok,
    ).toBe(true);
  });
});

describe("evidence for administrator-only matters (plan appendix C.1)", () => {
  const members = fixtureMembers();
  test("adminAuthored: the administrator and legacy human, never a member", () => {
    expect(adminAuthored({ members }, "human")).toBe(true);
    expect(adminAuthored({ members }, "human:M-1")).toBe(true);
    expect(adminAuthored({ members }, "human:M-2")).toBe(false);
    expect(adminAuthored({ members }, "human:M-9")).toBe(false);
    expect(adminAuthored({}, "human:M-1")).toBe(false);
    expect(adminAuthored({ members }, "system")).toBe(false);
    expect(adminAuthored({ members }, "assignment:A-1")).toBe(false);
    expect(
      adminEventActor({
        kind: "human",
        member_id: "M-2",
        project_role: "member",
      }),
    ).toBe(false);
    expect(
      adminEventActor({
        kind: "human",
        member_id: "M-1",
        project_role: "owner",
      }),
    ).toBe(true);
    // Events before C-987 carry no member and are the owner's.
    expect(adminEventActor({ kind: "human" })).toBe(true);
    expect(adminEventActor({ kind: "system" })).toBe(false);
  });

  test("a member's hold, unrelated declaration or answer authorizes nothing administrator-only", () => {
    const f = setup();
    const card = { ...f.state.cards[0], sensitive: true } as never;
    const hold = (set_by: string) =>
      windowYieldsToHold(
        {
          ...(card as object),
          hold: {
            reason: "r",
            resume_condition: "c",
            set_by,
            set_at: "2026-01-01T00:00:00.000Z",
          },
        } as never,
        members,
      );
    expect(hold("human:M-2")).toBe(false);
    expect(hold("human:M-1")).toBe(true);
    expect(hold("human")).toBe(true);
    const unrelated = (raised_by: string) =>
      mergeUnrelatedConfirmed(
        { merge_related: false, raised_by: raised_by as never },
        members,
      );
    expect(unrelated("human:M-2")).toBe(false);
    expect(unrelated("human:M-1")).toBe(true);
    expect(unrelated("human")).toBe(true);
    const q = f.ask();
    const answered = (resolved_by: string): Decision => ({
      ...q,
      status: "resolved",
      resolution: {
        option: "split",
        rationale: "拆",
        raw_quote: "拆",
        resolved_by: resolved_by as never,
        via: "needs_you",
        via_chain: [resolved_by as never],
        at: "2026-01-01T00:00:00.000Z",
      },
    });
    // Without cards to grade the decision, only the administrator counts.
    expect(personallyResolved(answered("human:M-2"), { members })).toBe(false);
    expect(personallyResolved(answered("human:M-1"), { members })).toBe(true);
    expect(personallyResolved(answered("human"), { members })).toBe(true);
    // C-988: an ordinary decision takes a member's answer; on a sensitive
    // card it does not.
    const state = { ...f.state, members };
    expect(personallyResolved(answered("human:M-2"), state)).toBe(true);
    const sensitive = {
      ...state,
      cards: state.cards.map((c) =>
        c.id === q.card_id ? { ...c, sensitive: true } : c,
      ),
    };
    expect(personallyResolved(answered("human:M-2"), sensitive)).toBe(false);
    expect(personallyResolved(answered("human:M-1"), sensitive)).toBe(true);
  });

  test("the owner's words for PM Ops are the administrator's comment only", () => {
    const f = setup();
    const q = f.ask("role:pm");
    const link = (entry: string) =>
      resolveDelegatedDecision(
        f.state,
        f.ops,
        {
          decision_id: q.id,
          option: "split",
          rationale: "所有者已在卡上选择",
          owner_record: { timeline_entry_id: entry as never },
        },
        io,
      );
    const byMember = f.say(`${q.id} 选 split`, member, {
      refs: [{ kind: "decision", id: q.id }],
    });
    expect(error(link(byMember.id))?.message).toContain("管理员本人");
  });
});

describe("PM Office transcription (ADR 0013 §7.2)", () => {
  test("without a source comment the Office cannot record a person's answer", () => {
    const f = setup(false);
    const q = f.ask();
    expect(error(f.transcribe(q))).toMatchObject({
      code: "validation_failed",
    });
    expect(f.state.decisions.find((x) => x.id === q.id)?.status).toBe("open");
  });

  test("the answer is the commenter's and the quote is the comment", () => {
    const f = setup(false);
    const q = f.ask();
    const said = f.say(`${q.id} 选 split`, human, {
      refs: [{ kind: "decision", id: q.id }],
    });
    const resolved = f.commit(f.transcribe(q, said.id)) as Decision;
    expect(resolved.resolution).toMatchObject({
      resolved_by: "human:M-1",
      raw_quote: said.body,
      via: "pm_office_chat",
      source_entry_id: said.id,
    });
  });

  test("a member's comment cannot carry an administrator-only answer", () => {
    const f = setup(false);
    const q = f.ask();
    const said = f.say(`${q.id} 选 split`, member, {
      refs: [{ kind: "decision", id: q.id }],
    });
    // C-988: the card turns sensitive, so the answer is the administrator's.
    f.state = {
      ...f.state,
      cards: f.state.cards.map((c) =>
        c.id === q.card_id ? { ...c, sensitive: true } : c,
      ),
    };
    expect(error(f.transcribe(q, said.id))?.message).toContain("管理员本人");
  });

  test("C-988: a member's comment carries an ordinary answer as the member's", () => {
    const f = setup(false);
    const q = f.ask();
    const said = f.say(`${q.id} 选 split`, member, {
      refs: [{ kind: "decision", id: q.id }],
    });
    f.commit(f.transcribe(q, said.id));
    expect(
      f.state.decisions.find((x) => x.id === q.id)?.resolution?.resolved_by,
    ).toBe(said.author);
    expect(said.author).toMatch(/^human:M-/u);
  });

  test.each([
    ["before the question", "before"],
    ["on another card", "elsewhere"],
    ["relayed by an Agent", "relay"],
    ["retracted by a revision", "revised"],
    ["not one explicit choice", "vague"],
    ["naming the other option", "other"],
  ] as const)("a source comment %s is refused", (_label, kind) => {
    const f = setup(false);
    const before = kind === "before" ? f.say("先说一句：选 split") : undefined;
    const q = f.ask();
    const ref = { refs: [{ kind: "decision" as const, id: q.id }] };
    const source =
      kind === "before"
        ? before
        : kind === "elsewhere"
          ? f.say(`${q.id} 选 split`, human, { ...ref, card: 2 })
          : kind === "relay"
            ? f.say(`${q.id} 选 split`, actor(), ref)
            : kind === "vague"
              ? f.say(`${q.id} 都可以，看着办`, human, ref)
              : kind === "other"
                ? f.say(`${q.id} 选 split 或 merge_in`, human, ref)
                : f.say(`${q.id} 选 split`, human, ref);
    if (!source) throw new Error("no source");
    if (kind === "revised")
      f.say(`${q.id} 选 merge_in`, human, { supersedes: source.id });
    expect(f.transcribe(q, source.id).ok).toBe(false);
    expect(f.state.decisions.find((x) => x.id === q.id)?.status).toBe("open");
  });

  test("a comment from before members existed is the migrated owner's answer", () => {
    const f = setup(false);
    const q = f.ask();
    const said = f.say(`${q.id} 选 split`, human, {
      refs: [{ kind: "decision", id: q.id }],
    });
    f.state = {
      ...f.state,
      legacy_human_member_id: "M-1" as never,
      timeline: f.state.timeline.map((e) =>
        e.id === said.id ? { ...e, author: "human" as const } : e,
      ),
    };
    const resolved = f.commit(f.transcribe(q, said.id)) as Decision;
    expect(resolved.resolution).toMatchObject({
      resolved_by: "human:M-1",
      via_chain: ["human:M-1", "assignment:A-5"],
    });
  });

  test("PM Ops cites a legacy owner comment as the administrator's record", () => {
    const f = setup();
    const q = f.ask("role:pm");
    const said = f.say(`${q.id} 选 split`, human, {
      refs: [{ kind: "decision", id: q.id }],
    });
    f.state = {
      ...f.state,
      timeline: f.state.timeline.map((e) =>
        e.id === said.id ? { ...e, author: "human" as const } : e,
      ),
    };
    const resolved = f.commit(
      resolveDelegatedDecision(
        f.state,
        f.ops,
        {
          decision_id: q.id,
          option: "split",
          rationale: "所有者已在卡上选择",
          owner_record: { timeline_entry_id: said.id },
        },
        io,
      ),
    ) as Decision;
    expect(resolved.resolution?.owner_record?.author).toBe("human:M-1");
  });

  test("a person never passes source_entry", () => {
    const f = setup(false);
    const q = f.ask();
    const said = f.say(`${q.id} 选 split`, human, {
      refs: [{ kind: "decision", id: q.id }],
    });
    expect(
      error(
        recordDecision(
          f.state,
          human,
          {
            decision_id: q.id,
            option: "split",
            rationale: "拆",
            raw_quote: "拆",
            source_entry: said.id,
          },
          io,
        ),
      ),
    ).toMatchObject({ code: "validation_failed" });
  });
});
