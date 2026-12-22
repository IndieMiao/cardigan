import { describe, expect, test } from "vitest";
import { DECISION_OTHER_OPTION } from "../decision-other.js";
import {
  DESIGN_FOLLOWUP_MISSING,
  designFollowupStatus,
  isDesignCard,
} from "../design-outcome.js";
import type {
  Assignment,
  Attachment,
  DesignFollowup,
  RoleReference,
  WorkItem,
} from "../entities.js";
import { extMessageItems } from "../ext-message.js";
import type { AttachmentId, TimelineEntryId } from "../ids.js";
import { ROLE_TOOL_ALLOWLISTS, type RoleKind } from "../role.js";
import { artifactCardTemplate, designCardTemplate } from "../templates.js";
import { postComment, recordDecision } from "./coordination.js";
import type { CommandState } from "./core.js";
import { attempt, CommandDraft } from "./core.js";
import { prepareDelivery, submitDelivery, submitReview } from "./delivery.js";
import type { DesignOutcomeInput } from "./design-outcome.js";
import { requestHumanCompletionReview } from "./human-completion.js";
import { createCard, updateCard } from "./pm.js";
import { systemCompleteCard } from "./system-completion.js";
import { systemRuleAttention } from "./system-rules.js";
import {
  actor,
  apply,
  assignment,
  card,
  fixture,
  human,
  ownerActor,
  ports,
  run,
  value,
} from "./test-fixtures.js";

const PLAIN = { changed: "设计稿", impact: "无", risk: "无" };
const packRole = (
  role_id: string,
  kind: Exclude<RoleKind, "standing">,
): RoleReference => ({
  role_id,
  role_version: 1,
  allowed_tools: ROLE_TOOL_ALLOWLISTS[kind],
  capabilities: [kind],
});
const roles = [
  packRole("ui_ux_designer", "produce"),
  packRole("design_director", "verify"),
  packRole("pm", "verify"),
];
const pmOps: Assignment = {
  ...(({ work_item_id: _w, ...rest }) => rest)(assignment(9, "pm")),
  scope: "standing",
  standing_mode: "ops",
};
const pmOffice: Assignment = {
  ...(({ work_item_id: _w, ...rest }) => rest)(assignment(8, "pm")),
  scope: "standing",
  standing_mode: "office",
};
const office = actor(8, "pm");
const system = { kind: "system" as const, project_id: human.project_id };
const designer = actor(1, "ui_ux_designer");
const director = actor(2, "design_director");
const subject = { kind: "doc_version" as const, value: "design-v1" };
const attention = (s: CommandState) =>
  systemRuleAttention(
    new CommandDraft(s, ownerActor(s.project_id), "list_needs_you"),
    s.events.at(-1)?.created_at ?? "",
  ).map((a) => a.card_id);

/** A design card whose draft the director has passed. */
async function passedDesign() {
  const p = ports();
  const base: CommandState = {
    ...fixture(),
    roles,
    card_templates: [],
    cards: [card(2)],
    work_items: [],
    assignments: [pmOps, pmOffice],
    runs: [],
  };
  const created = value(
    createCard(
      base,
      human,
      {
        title: "Settings page",
        goal: "Design the settings page",
        acceptance_criteria: ["Every state is drawn"],
        source: { kind: "quote", text: "Design the settings page" },
        template_id: "design",
        state_and_save: "无写入",
      },
      p,
    ),
  );
  let s = apply(base, created);
  const card_id = created.data.id;
  const items = s.work_items.filter((w) => w.card_id === card_id);
  const production = items.find((w) => w.kind === "produce") as WorkItem;
  const review = items.find((w) => w.kind === "verify") as WorkItem;
  const bind = (item: WorkItem, n: number, role_id: string) => ({
    ...assignment(n, role_id),
    work_item_id: item.id,
  });
  s = {
    ...s,
    work_items: s.work_items.map((w) =>
      w.id === production.id
        ? { ...w, status: "in_progress", assignment_id: bind(w, 1, "").id }
        : w.id === review.id
          ? { ...w, status: "ready", assignment_id: bind(w, 2, "").id }
          : w,
    ) as WorkItem[],
    assignments: [
      ...s.assignments,
      bind(production, 1, "ui_ux_designer"),
      bind(review, 2, "design_director"),
    ],
    runs: [run(1), run(2)],
  };
  const f = {
    p,
    card_id,
    production,
    state: s,
    async submit(params: Parameters<typeof prepareDelivery>[2]) {
      const verified = value(
        await prepareDelivery(f.state, designer, params, {
          verify: async () => ({ ok: true, value: [] }),
        }),
      );
      return submitDelivery(f.state, designer, params, verified, p);
    },
    async complete() {
      return f.submit({
        work_item_id: production.id,
        kind: "card_completion",
        plain_summary: PLAIN,
        summary: "Ready for approval",
        subject,
        requested_verifiers: [],
      });
    },
    outcome(input: DesignOutcomeInput) {
      const effect = value(
        updateCard(f.state, human, { card_id, design_outcome: input }, p),
      );
      f.state = apply(f.state, effect);
      return effect;
    },
    card() {
      const found = f.state.cards.find((c) => c.id === card_id);
      if (!found) throw new Error("Missing card");
      return found;
    },
    reviews() {
      return f.state.decisions.filter(
        (q) => q.card_id === card_id && q.trigger === "completion_review",
      );
    },
    openReview() {
      const q = f.reviews().find((q) => q.status === "open");
      if (!q) throw new Error("Missing open completion review");
      return q;
    },
    /** C-1077: PM Office (or the owner) carries out a resolved “其他”. */
    read(
      decision_id: string,
      option: string,
      rationale: string,
      who: typeof office = office,
      extra: { source_entry?: string; raw_quote?: string } = {},
    ) {
      return recordDecision(
        f.state,
        who,
        {
          decision_id: decision_id as never,
          option,
          rationale,
          raw_quote: extra.raw_quote ?? "",
          other_reading: true,
          ...(extra.source_entry
            ? { source_entry: extra.source_entry as never }
            : {}),
        },
        p,
      );
    },
    commit<T extends Parameters<typeof apply>[1]>(effect: T) {
      f.state = apply(f.state, effect);
      return effect;
    },
    producer() {
      return f.state.work_items.find((w) => w.id === production.id);
    },
    decide(option: string, words = "就这样") {
      const effect = value(
        recordDecision(
          f.state,
          human,
          {
            decision_id: f.openReview().id,
            option,
            rationale: words,
            raw_quote: words,
          },
          p,
        ),
      );
      f.state = apply(f.state, effect);
      return effect;
    },
  };
  const draft = value(
    await f.submit({
      work_item_id: production.id,
      kind: "design",
      summary: "Settings page draft",
      subject,
      requested_verifiers: [review.id],
    }),
  );
  f.state = apply(f.state, draft);
  f.state = apply(
    f.state,
    value(
      submitReview(
        f.state,
        director,
        {
          delivery_id: draft.data.id,
          target_sha: subject.value,
          kind: "design",
          issues: [],
        },
        p,
      ),
    ),
  );
  return f;
}

describe("C-954 design follow-up gate", () => {
  test("a design card without a follow-up cannot request completion and is told what is missing", async () => {
    const f = await passedDesign();
    expect(designFollowupStatus(f.card())).toEqual({
      status: "undecided",
      reason: "missing",
    });
    const refused = await f.complete();
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("invariant_violation");
    expect(refused.error.message).toBe(DESIGN_FOLLOWUP_MISSING);
    for (const part of ["实现卡编号", "项目记忆条目或设计文档", "“不做”加理由"])
      expect(refused.error.message).toContain(part);
    expect(f.reviews()).toHaveLength(0);
  });

  test.each<[string, DesignFollowup]>([
    [
      "an implementation card",
      { kind: "implementation_card", card_id: card(2).id },
    ],
    ["a memory entry", { kind: "memory", ref: "art/locked-components" }],
    ["a design document", { kind: "doc", ref: "locked-components.md LOCK-03" }],
    ["won't do with a reason", { kind: "none", reason: "现有页面已够用" }],
  ])("any one follow-up is enough: %s", async (_, followup) => {
    const f = await passedDesign();
    const effect = f.outcome({ followups: [followup] });
    expect(effect.events.map((e) => e.type)).toEqual([
      "design_outcome_updated",
    ]);
    expect(designFollowupStatus(f.card())).toEqual({ status: "decided" });
    f.state = apply(f.state, value(await f.complete()));
    f.decide("approve");
    expect(f.card()).toMatchObject({ status: "done", resolution: "done" });
  });

  test("follow-ups are validated and only design cards take them", async () => {
    const f = await passedDesign();
    const bad: DesignFollowup[][] = [
      [],
      [{ kind: "implementation_card", card_id: f.card_id }],
      [{ kind: "implementation_card", card_id: "C-999" as never }],
      [{ kind: "none", reason: " " }],
      [{ kind: "memory", ref: "" }],
    ];
    for (const followups of bad)
      expect(
        updateCard(
          f.state,
          human,
          { card_id: f.card_id, design_outcome: { followups } },
          f.p,
        ).ok,
      ).toBe(false);
    expect(
      updateCard(
        f.state,
        human,
        {
          card_id: card(2).id,
          design_outcome: { followups: [{ kind: "none", reason: "不做" }] },
        },
        f.p,
      ),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    expect(
      updateCard(
        f.state,
        human,
        {
          card_id: f.card_id,
          title: "x",
          design_outcome: { followups: [{ kind: "none", reason: "不做" }] },
        },
        f.p,
      ).ok,
    ).toBe(false);
  });

  test("an artifact card counts as a design card only when a design role produces it", () => {
    const item = (role_id: string) => ({
      template_key: artifactCardTemplate.primary_work_item_key,
      role_id,
      status: "in_progress" as const,
    });
    expect(isDesignCard(designCardTemplate, [])).toBe(true);
    expect(isDesignCard(artifactCardTemplate, [item("ui_ux_designer")])).toBe(
      true,
    );
    expect(isDesignCard(artifactCardTemplate, [item("tech_writer")])).toBe(
      false,
    );
    expect(
      isDesignCard({ id: "dev", primary_work_item_key: "development" }, [
        item("ui_ux_designer"),
      ]),
    ).toBe(false);
  });

  test("the system does not aggregate a flow-5 design completion without a follow-up, and says so once", async () => {
    const f = await passedDesign();
    f.state = {
      ...f.state,
      cards: f.state.cards.map((c) =>
        c.id === f.card_id ? { ...c, flow_version: 5 } : c,
      ),
    };
    const first = value(
      systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p),
    );
    expect(first.data).toBeNull();
    const deferred = first.events.filter(
      (e) => e.type === "design_followups_missing",
    );
    expect(deferred).toHaveLength(1);
    expect(first.timeline.map((t) => t.body).join("\n")).toContain(
      "系统未生成完成申请",
    );
    f.state = apply(f.state, first);
    expect(attention(f.state)).toContain(f.card_id);
    const again = value(
      systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p),
    );
    expect(again.events.map((e) => e.type)).not.toContain(
      "design_followups_missing",
    );
    f.outcome({ followups: [{ kind: "none", reason: "仅记录" }] });
    const done = value(
      systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p),
    );
    expect(done.data).toMatchObject({ kind: "card_completion" });
    f.state = apply(f.state, done);
    expect(f.reviews().filter((q) => q.status === "open")).toHaveLength(1);
    expect(attention(f.state)).not.toContain(f.card_id);
  });

  test("a completion review opened before the rule still passes without a follow-up (no look-back)", async () => {
    const f = await passedDesign();
    f.outcome({ followups: [{ kind: "none", reason: "旧卡" }] });
    f.state = apply(f.state, value(await f.complete()));
    // A card whose request predates C-954 carries no outcome at all.
    f.state = {
      ...f.state,
      cards: f.state.cards.map((c) => {
        if (c.id !== f.card_id) return c;
        const { design_outcome: _, ...legacy } = c;
        return legacy;
      }),
    };
    f.decide("approve");
    expect(f.card()).toMatchObject({ status: "done" });
    expect(f.card().design_outcome?.conclusion).toMatchObject({
      option: "approve",
    });
  });
});

describe("C-954 schemes in the completion review", () => {
  const schemes = [
    {
      key: "A",
      description: "方案 A：卡片式布局",
      requires_implementation: true,
    },
    {
      key: "B",
      description: "方案 B：列表布局",
      requires_implementation: false,
    },
  ];

  test("the one completion review carries the schemes, keep-current and needs-changes; the choice is the conclusion", async () => {
    const f = await passedDesign();
    f.outcome({
      followups: [{ kind: "doc", ref: "settings.md §2" }],
      options: schemes,
    });
    f.state = apply(f.state, value(await f.complete()));
    const q = f.openReview();
    expect(q.options.map((o) => o.key)).toEqual([
      "A",
      "B",
      "keep_current",
      "reject",
    ]);
    expect(q.options.map((o) => o.description)).toEqual([
      "方案 A：卡片式布局",
      "方案 B：列表布局",
      "维持现状",
      "需要修改",
    ]);
    expect(q.recommended).toBe("A");
    const effect = f.decide("B");
    expect(effect.events.map((e) => e.type)).toContain(
      "design_conclusion_recorded",
    );
    expect(f.card()).toMatchObject({
      status: "done",
      design_outcome: {
        conclusion: {
          option: "B",
          description: "方案 B：列表布局",
          requires_implementation: false,
          decision_id: q.id,
        },
      },
    });
    expect(designFollowupStatus(f.card())).toEqual({ status: "decided" });
    // No second decision is raised to pick the scheme.
    expect(
      f.state.decisions.filter((d) => d.card_id === f.card_id),
    ).toHaveLength(1);
  });

  test("needs-changes sends the design back; keep-current passes", async () => {
    const f = await passedDesign();
    f.outcome({
      followups: [{ kind: "none", reason: "维持" }],
      options: schemes,
    });
    f.state = apply(f.state, value(await f.complete()));
    f.decide("reject");
    expect(f.card().status).toBe("in_progress");
    expect(f.card().design_outcome?.conclusion).toBeUndefined();
    f.state = apply(f.state, value(await f.complete()));
    f.decide("keep_current");
    expect(f.card()).toMatchObject({
      status: "done",
      design_outcome: {
        conclusion: { option: "keep_current", requires_implementation: false },
      },
    });
  });

  test("a code-changing scheme without an implementation card leaves the follow-up undecided until PM registers one", async () => {
    const f = await passedDesign();
    f.outcome({
      followups: [{ kind: "doc", ref: "settings.md" }],
      options: schemes,
    });
    f.state = apply(f.state, value(await f.complete()));
    const effect = f.decide("A");
    expect(f.card().status).toBe("done");
    expect(designFollowupStatus(f.card())).toEqual({
      status: "undecided",
      reason: "needs_implementation_card",
    });
    expect(
      effect.events.find((e) => e.type === "design_outcome_undecided")?.payload,
    ).toMatchObject({ reason: "needs_implementation_card" });
    // PM opens the implementation card in the same round and registers it.
    const updated = f.outcome({
      followups: [
        { kind: "doc", ref: "settings.md" },
        { kind: "implementation_card", card_id: card(2).id },
      ],
    });
    expect(updated.events[0]?.payload).toMatchObject({
      undecided_cleared: true,
    });
    expect(designFollowupStatus(f.card())).toEqual({ status: "decided" });
    expect(f.card().design_outcome?.conclusion?.option).toBe("A");
  });

  test("changing the schemes under an open review updates it in place (C-1078); scheme keys are validated", async () => {
    const f = await passedDesign();
    f.outcome({ followups: [{ kind: "none", reason: "x" }], options: schemes });
    f.state = apply(f.state, value(await f.complete()));
    const before = f.openReview();
    f.outcome({ options: [schemes[1] as (typeof schemes)[number]] });
    expect(f.reviews()).toHaveLength(1);
    expect(f.openReview().id).toBe(before.id);
    expect(f.openReview().recommended).toBe("B");
    expect(f.openReview().options.map((o) => o.key)).toEqual([
      "B",
      "keep_current",
      "reject",
    ]);
    for (const options of [
      [{ key: "reject", description: "x", requires_implementation: false }],
      [
        { key: "A", description: "x", requires_implementation: false },
        { key: "A", description: "y", requires_implementation: false },
      ],
      [{ key: "A", description: "x" }],
    ])
      expect(
        updateCard(
          f.state,
          human,
          {
            card_id: f.card_id,
            design_outcome: { options: options as never },
          },
          f.p,
        ).ok,
      ).toBe(false);
  });
});

describe("C-1077 其他 on a completion review is carried out, not asked again", () => {
  const schemes = [
    {
      key: "A",
      description: "方案 A：卡片式布局",
      requires_implementation: false,
    },
    {
      key: "B",
      description: "方案 B：列表布局",
      requires_implementation: false,
    },
  ];
  // FEY-C-69: the owner's words on Q-60 and Q-61.
  const WORDS = "重新设计，改成浅色主题，面向年轻女性用户";
  const pending = (status: string) =>
    ["open", "provisional", "snoozed"].includes(status);

  /** A flow-5 design card whose system completion awaits the owner. */
  async function fey() {
    const f = await passedDesign();
    f.state = {
      ...f.state,
      cards: f.state.cards.map((c) =>
        c.id === f.card_id ? { ...c, flow_version: 5 } : c,
      ),
    };
    f.outcome({
      followups: [{ kind: "doc", ref: "settings.md" }],
      options: schemes,
    });
    const completion = f.commit(
      value(systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p)),
    ).data;
    if (!completion) throw new Error("Missing completion");
    const verifier = f.state.work_items.find(
      (w) => w.card_id === f.card_id && w.kind === "verify",
    ) as WorkItem;
    return { f, completion, verifier };
  }
  const delivery = (s: CommandState, id: string) =>
    s.deliveries.find((v) => v.id === id);

  test("FEY-C-69 replay 1: “重新设计……” read as needs-changes returns the design to its author at once, with no second review", async () => {
    const { f, completion } = await fey();
    const q = f.openReview();
    f.decide(DECISION_OTHER_OPTION, WORDS);
    // Nothing is raised again; the card waits for PM Office, listed for PM.
    expect(f.reviews().filter((r) => pending(r.status))).toHaveLength(0);
    expect(f.card().status).toBe("review");
    expect(attention(f.state)).toContain(f.card_id);
    expect(
      updateCard(
        f.state,
        human,
        {
          card_id: f.card_id,
          design_outcome: { reask: { note: "重发" } } as never,
        },
        f.p,
      ),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    // PM Ops cannot carry it out; PM Office can, with its reading.
    expect(f.read(q.id, "reject", "要求重做", actor(9, "pm")).ok).toBe(false);
    const read = f.commit(value(f.read(q.id, "reject", "所有者要求重新设计")));
    expect(f.card().status).toBe("in_progress");
    expect(delivery(f.state, completion.id)?.status).toBe("rejected");
    expect(f.producer()?.status).toBe("changes_requested");
    expect(
      read.events.find((e) => e.type === "completion_reviewed")?.payload,
    ).toMatchObject({
      decision_id: q.id,
      verdict: "reject",
      rework_note: WORDS,
      other_reading: true,
    });
    const entry = read.timeline.find(
      (t) => t.type === "status_change" && t.decision_id === q.id,
    );
    expect(entry?.body).toContain(`按你在 ${q.id} 的原话归为“需要修改”`);
    expect(entry?.body).toContain(WORDS);
    expect(f.state.decisions.find((d) => d.id === q.id)).toMatchObject({
      status: "resolved",
      resolution: { option: DECISION_OTHER_OPTION, raw_quote: WORDS },
      other_reading: { option: "reject", raw_quote: WORDS },
    });
    expect(f.reviews()).toHaveLength(1);
    expect(f.card().design_outcome?.undecided).toBeUndefined();
    expect(attention(f.state)).not.toContain(f.card_id);
    // The same reading twice, or on a review not answered with “其他”, is refused.
    expect(f.read(q.id, "reject", "再退一次").ok).toBe(false);
  });

  test("words naming a scheme carry out that scheme as the conclusion", async () => {
    const { f } = await fey();
    const q = f.openReview();
    f.decide(DECISION_OTHER_OPTION, "就用列表那版");
    f.commit(value(f.read(q.id, "B", "所有者指明列表布局，即方案 B")));
    expect(f.card()).toMatchObject({
      status: "done",
      design_outcome: { conclusion: { option: "B", decision_id: q.id } },
    });
    expect(f.reviews()).toHaveLength(1);
  });

  test("the owner can revise a reading: in a comment PM Office cites, or directly, until the author delivers again", async () => {
    const { f, completion } = await fey();
    const q = f.openReview();
    f.decide(DECISION_OTHER_OPTION, WORDS);
    f.commit(value(f.read(q.id, "reject", "要求重做")));
    // PM Office cannot change its own reading without the owner's word.
    expect(f.read(q.id, "A", "改主意了")).toMatchObject({
      ok: false,
      error: { code: "validation_failed" },
    });
    const said = f.commit(
      value(
        postComment(
          f.state,
          human,
          { card_id: f.card_id, body: "不是重做，我选方案 A" },
          f.p,
        ),
      ),
    ).timeline[0];
    if (!said) throw new Error("Missing comment");
    const revised = f.commit(
      value(
        f.read(q.id, "A", "所有者在评论里改选方案 A", office, {
          source_entry: said.id,
        }),
      ),
    );
    expect(revised.timeline.map((t) => t.body).join("\n")).toContain(
      `改判为“方案 A：卡片式布局”（原归为“需要修改”）`,
    );
    expect(delivery(f.state, completion.id)?.status).toBe("accepted");
    expect(f.producer()?.status).toBe("accepted");
    expect(f.card()).toMatchObject({
      status: "done",
      design_outcome: { conclusion: { option: "A" } },
    });
    expect(
      f.state.decisions.find((d) => d.id === q.id)?.other_reading,
    ).toMatchObject({
      option: "A",
      raw_quote: "不是重做，我选方案 A",
      source_entry_id: said.id,
      previous: [{ option: "reject", raw_quote: WORDS }],
    });
    expect(f.reviews()).toHaveLength(1);
  });

  test("the owner revises directly; once the author has delivered again the return stays", async () => {
    const direct = await fey();
    const first = direct.f.openReview();
    direct.f.decide(DECISION_OTHER_OPTION, WORDS);
    direct.f.commit(value(direct.f.read(first.id, "reject", "要求重做")));
    direct.f.commit(
      value(
        direct.f.read(first.id, "B", "我要的是 B", human, {
          raw_quote: "选 B",
        }),
      ),
    );
    expect(direct.f.card().design_outcome?.conclusion?.option).toBe("B");

    const { f, completion, verifier } = await fey();
    const q = f.openReview();
    f.decide(DECISION_OTHER_OPTION, WORDS);
    f.commit(value(f.read(q.id, "reject", "要求重做")));
    await redeliver(f, verifier);
    expect(delivery(f.state, completion.id)?.status).toBe("superseded");
    expect(
      f.read(q.id, "B", "我要的是 B", human, { raw_quote: "选 B" }),
    ).toMatchObject({
      ok: false,
      error: { code: "stale_target" },
    });
  });

  /** The author's rework Run delivers a new design and the director passes it. */
  async function redeliver(
    f: Awaited<ReturnType<typeof fey>>["f"],
    verifier: WorkItem,
    version = "design-v2",
  ) {
    // A new Run for the author and the director, as the dispatcher would.
    f.state = {
      ...f.state,
      runs: [
        ...f.state.runs.map((r) => ({ ...r, status: "completed" as const })),
        run(21, 1),
        run(22, 2),
      ],
      work_items: f.state.work_items.map((w) =>
        w.id === f.production.id
          ? ({ ...w, status: "in_progress" } as WorkItem)
          : w,
      ),
    };
    const draft = f.commit(
      value(
        await f.submit({
          work_item_id: f.production.id,
          kind: "design",
          summary: "Settings page redesign",
          subject: { kind: "doc_version", value: version },
          requested_verifiers: [verifier.id],
        }),
      ),
    ).data;
    f.commit(
      value(
        submitReview(
          f.state,
          director,
          {
            delivery_id: draft.id,
            target_sha: version,
            kind: "design",
            issues: [],
          },
          f.p,
        ),
      ),
    );
    return draft;
  }

  test("FEY-C-69 replay 2: after “需要修改” the author reworks with the words; card and design edits never resend the same output", async () => {
    const { f, completion, verifier } = await fey();
    f.decide("reject", WORDS);
    expect(f.card().status).toBe("in_progress");
    expect(f.producer()?.status).toBe("changes_requested");
    expect(
      f.state.events.findLast((e) => e.type === "completion_reviewed")?.payload,
    ).toMatchObject({ verdict: "reject", rework_note: WORDS });
    const asked = f.state.events.filter(
      (e) => e.type === "decision_requested",
    ).length;
    // PM Office edits the criteria and the schemes three times (D-146..148).
    for (const n of [1, 2, 3]) {
      f.commit(
        value(
          updateCard(
            f.state,
            human,
            { card_id: f.card_id, acceptance_criteria: [`浅色主题第 ${n} 版`] },
            f.p,
          ),
        ),
      );
      f.outcome({ options: n === 2 ? null : schemes.slice(0, n) });
      expect(
        value(systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p))
          .data,
      ).toBeNull();
    }
    expect(
      f.state.deliveries.filter((v) => v.kind === "card_completion"),
    ).toEqual([
      expect.objectContaining({ id: completion.id, status: "rejected" }),
    ]);
    expect(
      f.state.events.filter((e) => e.type === "decision_requested"),
    ).toHaveLength(asked);
    expect(f.reviews()).toHaveLength(1);
    // The author's new delivery is what the next completion is built from.
    const redesign = await redeliver(f, verifier);
    const next = f.commit(
      value(systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p)),
    ).data;
    expect(next?.system_completion?.products.map((v) => v.delivery_id)).toEqual(
      [redesign.id],
    );
    expect(delivery(f.state, completion.id)?.status).toBe("superseded");
    expect(f.reviews().filter((r) => pending(r.status))).toHaveLength(1);
  });

  test("one pending review per delivery: the same question raised again is the one pending, and never again after “其他”", async () => {
    const { f, completion } = await fey();
    const q = f.openReview();
    const again = new CommandDraft(
      f.state,
      system,
      "system_complete_card",
      f.p,
    );
    expect(requestHumanCompletionReview(again, f.card(), completion)?.id).toBe(
      q.id,
    );
    expect(again.events).toHaveLength(0);
    f.decide(DECISION_OTHER_OPTION, WORDS);
    const after = new CommandDraft(
      f.state,
      system,
      "system_complete_card",
      f.p,
    );
    const refused = attempt(() =>
      requestHumanCompletionReview(after, f.card(), completion),
    );
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "illegal_transition" },
    });
    if (!refused.ok) expect(refused.error.message).toContain("不能原样重发");
  });

  // FEY-C-69 Q-68/Q-69: PM Office swaps the image numbers in the schemes
  // seconds after the system raised the review.
  const redrawn = schemes.map((o) => ({
    ...o,
    description: `${o.description}（见图 ${o.key}-2）`,
  }));

  test("C-1078 FEY-C-69 replay 00:57:46~56: new schemes on the unanswered review keep one decision, pushed once, showing the new schemes", async () => {
    const { f } = await fey();
    const q = f.openReview();
    const requested = () =>
      f.state.events.filter(
        (e) => e.type === "decision_requested" && e.card_id === f.card_id,
      );
    expect(requested()).toHaveLength(1);
    const effect = f.outcome({ options: redrawn });
    expect(effect.events.map((e) => e.type)).toEqual([
      "design_outcome_updated",
      "decision_revised",
    ]);
    expect(effect.events[1]?.payload).toMatchObject({ decision_id: q.id });
    expect(effect.timeline.find((t) => t.decision_id === q.id)?.body).toContain(
      `${q.id} 的选项已更新`,
    );
    expect(f.reviews()).toHaveLength(1);
    expect(f.openReview()).toMatchObject({
      id: q.id,
      status: "open",
      question: q.question,
      recommended: "A",
    });
    expect(f.openReview().options.map((o) => o.description)).toEqual([
      "方案 A：卡片式布局（见图 A-2）",
      "方案 B：列表布局（见图 B-2）",
      "维持现状",
      "需要修改",
    ]);
    expect(requested()).toHaveLength(1);
    // One Needs You item, so one push; its content is read when sent.
    expect(
      extMessageItems(f.state, f.state.project_id)
        .filter((i) => i.card_id === f.card_id && !i.handled)
        .map((i) => i.item_id),
    ).toEqual([q.id]);
    // The same schemes again change nothing.
    expect(f.outcome({ options: redrawn }).events.map((e) => e.type)).toEqual([
      "design_outcome_updated",
    ]);
    f.decide("B");
    expect(f.card()).toMatchObject({
      status: "done",
      design_outcome: {
        conclusion: {
          option: "B",
          description: "方案 B：列表布局（见图 B-2）",
          decision_id: q.id,
        },
      },
    });
  });

  test("C-1078: a snoozed review is updated in place and stays snoozed; a suggestion on a scheme that is gone is dropped", async () => {
    const { f } = await fey();
    const q = f.openReview();
    const snooze = {
      reason: "晚点看",
      until: "2099-01-01T00:00:00.000Z",
      at: "2026-01-01T00:00:00.000Z",
      by: "human" as const,
    };
    f.state = {
      ...f.state,
      decisions: f.state.decisions.map((d) =>
        d.id === q.id
          ? {
              ...d,
              status: "snoozed" as const,
              snooze,
              suggestion: {
                option: "A",
                rationale: "A 更清楚",
                by: "human" as const,
                at: "2026-01-01T00:00:00.000Z",
                basis: "x",
              },
            }
          : d,
      ),
    };
    f.outcome({ options: [redrawn[1] as (typeof redrawn)[number]] });
    const after = f.reviews();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: q.id, status: "snoozed", snooze });
    expect(after[0]?.options.map((o) => o.key)).toEqual([
      "B",
      "keep_current",
      "reject",
    ]);
    expect(after[0]?.suggestion).toBeUndefined();
  });

  test("C-1078: a review already answered is left as it was when the schemes change", async () => {
    const { f } = await fey();
    const q = f.openReview();
    f.decide(DECISION_OTHER_OPTION, WORDS);
    const answered = f.state.decisions.find((d) => d.id === q.id);
    const effect = f.outcome({ options: redrawn });
    expect(effect.events.map((e) => e.type)).toEqual([
      "design_outcome_updated",
    ]);
    expect(f.state.decisions.find((d) => d.id === q.id)).toEqual(answered);
    expect(f.reviews()).toHaveLength(1);
  });
});

describe("C-1079 the first system completion review shows the product's files", () => {
  const schemes = [
    { key: "A", description: "方案 A", requires_implementation: false },
    { key: "B", description: "方案 B", requires_implementation: false },
  ];
  /** Eight images on the design card, the first six shown (C-809 limit). */
  const images = (card_id: string, attach_to: Attachment["attach_to"]) =>
    Array.from(
      { length: 8 },
      (_, i) =>
        ({
          id: `attachment-${837 + i}` as AttachmentId,
          sha256: String(837 + i).padStart(64, "0"),
          mime: "image/png",
          size: 10,
          card_id,
          uploaded_by: "human",
          storage_path: `blobs/${837 + i}`,
          attach_to,
          kind: "evidence",
        }) as Attachment,
    );
  const shown = Array.from({ length: 6 }, (_, i) => `attachment-${837 + i}`);

  /** FEY-C-69 D-152→D-153: a flow-5 design card whose draft carries images. */
  async function designWithImages(listed: boolean) {
    const f = await passedDesign();
    const draft = f.state.deliveries.find(
      (v) => v.work_item_id === f.production.id && v.kind === "design",
    );
    if (!draft) throw new Error("Missing design delivery");
    const files = images(
      f.card_id,
      listed
        ? { kind: "timeline_entry", id: `${f.card_id}#1` as TimelineEntryId }
        : { kind: "delivery", id: draft.id },
    );
    f.state = {
      ...f.state,
      attachments: [...f.state.attachments, ...files],
      cards: f.state.cards.map((c) =>
        c.id === f.card_id ? { ...c, flow_version: 5 } : c,
      ),
      // Q-63: the draft lists its files; D-150/D-152: it lists none.
      deliveries: f.state.deliveries.map((v) =>
        v.id === draft.id
          ? { ...v, attachments: listed ? files.map((a) => a.id) : [] }
          : v,
      ),
    };
    // Q-70: the schemes were set before the director passed; nothing re-raises.
    f.outcome({
      followups: [{ kind: "doc", ref: "settings.md" }],
      options: schemes,
    });
    return { f, draft };
  }

  test.each([
    ["uploaded onto the product delivery (FEY-C-69 Q-70)", false],
    ["listed on the product delivery (Q-63)", true],
  ])(
    "files %s are on the first review, and the same after a re-raise",
    async (_label, listed) => {
      const { f, draft } = await designWithImages(listed);
      const effect = f.commit(
        value(systemCompleteCard(f.state, system, { card_id: f.card_id }, f.p)),
      );
      const completion = effect.data;
      expect(completion?.system_completion?.products).toEqual([
        expect.objectContaining({ delivery_id: draft.id }),
      ]);
      // Exactly one review was raised, and it carries the files from the start.
      expect(
        effect.events.filter((e) => e.type === "decision_requested"),
      ).toHaveLength(1);
      const first = f.openReview();
      expect(first).toMatchObject({
        target: { delivery_id: completion?.id },
        attachment_ids: shown,
        attachments_omitted: 2,
      });
      // PM changes the schemes under the open review (Q-68→Q-69): same files.
      f.outcome({ options: schemes.slice(0, 1) });
      const again = f.openReview();
      expect(again.options.map((o) => o.key)).toEqual([
        "A",
        "keep_current",
        "reject",
      ]);
      expect(again.attachment_ids).toEqual(first.attachment_ids);
      expect(again.attachments_omitted).toBe(first.attachments_omitted);
    },
  );
});
