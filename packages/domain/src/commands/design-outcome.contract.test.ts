import { describe, expect, test } from "vitest";
import { DECISION_OTHER_OPTION } from "../decision-other.js";
import {
  DESIGN_FOLLOWUP_MISSING,
  designFollowupStatus,
  isDesignCard,
} from "../design-outcome.js";
import type {
  Assignment,
  DesignFollowup,
  RoleReference,
  WorkItem,
} from "../entities.js";
import { ROLE_TOOL_ALLOWLISTS, type RoleKind } from "../role.js";
import { artifactCardTemplate, designCardTemplate } from "../templates.js";
import { recordDecision } from "./coordination.js";
import type { CommandState } from "./core.js";
import { CommandDraft } from "./core.js";
import { prepareDelivery, submitDelivery, submitReview } from "./delivery.js";
import type { DesignOutcomeInput } from "./design-outcome.js";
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
const system = { kind: "system" as const, project_id: human.project_id };
const designer = actor(1, "ui_ux_designer");
const director = actor(2, "design_director");
const subject = { kind: "doc_version" as const, value: "design-v1" };
const attention = (s: CommandState) =>
  systemRuleAttention(
    new CommandDraft(
      s,
      { kind: "human", project_id: s.project_id },
      "list_needs_you",
    ),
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
    assignments: [pmOps],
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

  test("changing the schemes under an open review re-raises it; scheme keys are validated", async () => {
    const f = await passedDesign();
    f.outcome({ followups: [{ kind: "none", reason: "x" }], options: schemes });
    f.state = apply(f.state, value(await f.complete()));
    const before = f.openReview();
    f.outcome({ options: [schemes[1] as (typeof schemes)[number]] });
    expect(f.state.decisions.find((q) => q.id === before.id)?.status).toBe(
      "superseded",
    );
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

describe("C-954 其他 on a design card is no conclusion", () => {
  test("free text keeps the follow-up undecided, writes the timeline and tells PM; a re-raised review settles it", async () => {
    const f = await passedDesign();
    f.outcome({
      followups: [{ kind: "doc", ref: "settings.md" }],
      options: [
        { key: "A", description: "方案 A", requires_implementation: false },
        { key: "B", description: "方案 B", requires_implementation: false },
      ],
    });
    f.state = apply(f.state, value(await f.complete()));
    const first = f.openReview();
    const effect = f.decide(DECISION_OTHER_OPTION, "已经在详情拍板了");
    expect(f.card().status).toBe("review");
    expect(designFollowupStatus(f.card())).toEqual({
      status: "undecided",
      reason: "other",
    });
    expect(f.card().design_outcome).toMatchObject({
      undecided: {
        reason: "other",
        decision_id: first.id,
        raw_quote: "已经在详情拍板了",
      },
    });
    expect(f.card().design_outcome?.conclusion).toBeUndefined();
    const event = effect.events.find(
      (e) => e.type === "design_outcome_undecided",
    );
    expect(event?.payload).toMatchObject({
      reason: "other",
      decision_id: first.id,
      raw_quote: "已经在详情拍板了",
    });
    const entry = effect.timeline.find((t) => t.event_seq === event?.seq);
    expect(entry?.body).toContain("不算定案");
    expect(entry?.body).toContain("已经在详情拍板了");
    expect(attention(f.state)).toContain(f.card_id);

    // PM reads the owner's words as scheme B and re-raises the one review.
    const reask = f.outcome({
      reask: { note: "所有者在详情里写了选列表布局", recommended: "B" },
    });
    expect(reask.events.map((e) => e.type)).toContain("design_review_reasked");
    const second = f.openReview();
    expect(second.id).not.toBe(first.id);
    expect(second.recommended).toBe("B");
    expect(second.context).toContain("所有者在详情里写了选列表布局");
    expect(f.card().design_outcome?.undecided).toMatchObject({
      reason: "other",
      pm_mapping: { recommended: "B", decision_id: second.id },
    });
    // Still undecided until the owner picks a preset option.
    expect(designFollowupStatus(f.card()).status).toBe("undecided");
    f.decide("B");
    expect(f.card()).toMatchObject({ status: "done" });
    expect(f.card().design_outcome?.undecided).toBeUndefined();
    expect(f.card().design_outcome?.conclusion?.option).toBe("B");
  });

  test("re-asking needs a pending completion and no open review, and a known option", async () => {
    const f = await passedDesign();
    f.outcome({ followups: [{ kind: "none", reason: "x" }] });
    const reask = (recommended?: string) =>
      updateCard(
        f.state,
        human,
        {
          card_id: f.card_id,
          design_outcome: {
            reask: { note: "重发", ...(recommended ? { recommended } : {}) },
          },
        },
        f.p,
      );
    expect(reask().ok).toBe(false);
    f.state = apply(f.state, value(await f.complete()));
    expect(reask().ok).toBe(false);
    f.decide(DECISION_OTHER_OPTION, "再想想");
    expect(reask("Z")).toMatchObject({
      ok: false,
      error: { code: "validation_failed" },
    });
    expect(reask("approve").ok).toBe(true);
  });
});
