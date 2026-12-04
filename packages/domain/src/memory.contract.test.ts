import { describe, expect, test } from "vitest";
import type { Actor } from "./entities.js";
import {
  applyMemoryPlan,
  canTransitionMemoryRevision,
  checkMemoryInvariants,
  checkMemoryPlan,
  currentMemoryRevision,
  decideMemoryAsOwner,
  editMemory,
  MEMORY_REVISION_STATUSES,
  MEMORY_SUMMARY_MAX_LENGTH,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemorySnapshot,
  memoryInvariantViolations,
  memoryPrincipal,
  proposeMemoryChange,
  reviewMemoryProposal,
  rollbackMemory,
  setMemoryOwnerConfirm,
  setMemoryRetired,
  validateMemoryAssetRefs,
  validateMemoryContent,
  validateMemoryKey,
  validateMemoryScope,
} from "./memory.js";

/**
 * C-880 §2.3: memory entries and revisions. Every transition below is
 * applied to a snapshot and the result is checked against the invariants,
 * the same way the store commits them.
 */

const owner: MemoryPrincipal = { kind: "owner" };
const system: MemoryPrincipal = { kind: "system" };
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
};
const agent: MemoryPrincipal = {
  kind: "agent",
  assignment_id: "A-2",
  role_id: "coder",
};
const sources = [{ kind: "card_entry", ref: "C-12#3" }];

let n = 0;
const ids = () => {
  n += 1;
  return { entry_id: "MEM-1", revision_id: `MR-${n}` };
};
const at = (minute: number) =>
  `2026-12-04T00:${String(minute).padStart(2, "0")}:00.000Z`;

const empty: MemorySnapshot = { entry: undefined, revisions: [] };

function apply(snapshot: MemorySnapshot, plan: MemoryPlan): MemorySnapshot {
  const checked = checkMemoryPlan(snapshot, plan);
  if (!checked.ok) throw new Error(checked.error.message);
  const next = applyMemoryPlan(snapshot, plan);
  const invariants = checkMemoryInvariants(next);
  if (!invariants.ok) throw new Error(invariants.error.message);
  return next;
}

function ok<T>(
  result: { ok: true; value: T } | { ok: false; error: { message: string } },
): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

type Input = MemoryProposalInput & { readonly owner_summary?: unknown };
const base = (over: Partial<Input> = {}): Input => ({
  scope: "project",
  scope_ref: "sensen",
  key: "art.style",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和水彩，暖色调",
  body: "人物线条细，背景留白。",
  sources,
  reason: "所有者 12-04 口径",
  ...over,
});

function created(
  input: Partial<MemoryProposalInput> = {},
  by: MemoryPrincipal = owner,
): MemorySnapshot {
  return apply(
    empty,
    ok(
      editMemory(empty, base(input), {
        project_id: "sensen",
        principal: by,
        ids: ids(),
        now: at(0),
      }),
    ),
  );
}

function propose(
  snapshot: MemorySnapshot,
  input: Partial<MemoryProposalInput>,
  by: MemoryPrincipal = agent,
  minute = 1,
) {
  const plan = ok(
    proposeMemoryChange(snapshot, base(input), {
      project_id: "sensen",
      principal: by,
      ids: ids(),
      now: at(minute),
    }),
  );
  return { next: apply(snapshot, plan), id: plan.revision_id as string };
}

describe("revision status machine", () => {
  test("only proposed→confirmed|rejected|stale|superseded and confirmed→superseded move", () => {
    const allowed = MEMORY_REVISION_STATUSES.flatMap((from) =>
      MEMORY_REVISION_STATUSES.filter((to) =>
        canTransitionMemoryRevision(from, to),
      ).map((to) => `${from}→${to}`),
    );
    expect(allowed).toEqual([
      "proposed→confirmed",
      "proposed→rejected",
      // accept_with_edits replaces the proposal with an edited copy.
      "proposed→superseded",
      "proposed→stale",
      "confirmed→superseded",
    ]);
  });

  test("a plan that moves a terminal revision is refused", () => {
    const s = created();
    const current = currentMemoryRevision(s);
    if (!current) throw new Error("no current");
    const bad: MemoryPlan = {
      entry: s.entry as NonNullable<MemorySnapshot["entry"]>,
      entry_is_new: false,
      inserts: [],
      updates: [{ ...current, status: "proposed", review_stage: "pm" }],
      event: { type: "memory_edited", payload: {} },
      revision_id: null,
    };
    expect(checkMemoryPlan(s, bad)).toMatchObject({
      ok: false,
      error: { code: "invariant_violation" },
    });
  });
});

describe("every active entry has exactly one confirmed current revision", () => {
  test("owner creates an entry: active with r1 confirmed", () => {
    const s = created();
    expect(s.entry).toMatchObject({ status: "active", kind: "rule" });
    expect(s.revisions.map((r) => [r.number, r.status])).toEqual([
      [1, "confirmed"],
    ]);
    expect(s.entry?.current_revision_id).toBe(s.revisions[0]?.id);
  });

  test("a confirmed change supersedes the old revision, never deletes it", () => {
    let s = created();
    s = apply(
      s,
      ok(
        editMemory(s, base({ summary: "高饱和" }), {
          project_id: "sensen",
          principal: owner,
          ids: ids(),
          now: at(2),
        }),
      ),
    );
    expect(s.revisions.map((r) => [r.number, r.status, r.summary])).toEqual([
      [1, "superseded", "低饱和水彩，暖色调"],
      [2, "confirmed", "高饱和"],
    ]);
  });

  test("the checker catches two confirmed revisions or a pending entry with one", () => {
    const s = created();
    const r1 = s.revisions[0];
    if (!r1 || !s.entry) throw new Error("setup");
    expect(
      memoryInvariantViolations({
        entry: s.entry,
        revisions: [r1, { ...r1, id: "MR-x", number: 2 }],
      }).length,
    ).toBeGreaterThan(0);
    expect(
      memoryInvariantViolations({
        entry: { ...s.entry, status: "pending", current_revision_id: null },
        revisions: [r1],
      }).length,
    ).toBeGreaterThan(0);
    expect(
      memoryInvariantViolations({
        entry: s.entry,
        revisions: [{ ...r1, number: 2 }],
      }),
    ).toContain("版本号须从 1 连续递增");
  });

  test("a new key proposed by an Agent stays pending until confirmed", () => {
    const { next, id } = propose(empty, {});
    expect(next.entry).toMatchObject({
      status: "pending",
      current_revision_id: null,
    });
    const reviewed = apply(
      next,
      ok(
        reviewMemoryProposal(
          next,
          { revision_id: id, verdict: "accept" },
          { principal: pm, now: at(3) },
        ),
      ),
    );
    expect(reviewed.entry).toMatchObject({
      status: "active",
      current_revision_id: id,
    });
  });
});

describe("permissions (§3)", () => {
  test("memoryPrincipal: only a standing PM in Office mode reviews", () => {
    const assignmentActor = {
      kind: "assignment",
      project_id: "sensen",
      assignment_id: "A-1",
      role_id: "pm",
      role_version: 1,
      allowed_tools: [],
      capabilities: [],
    } as unknown as Actor;
    expect(
      memoryPrincipal(assignmentActor, {
        scope: "standing",
        role_id: "pm",
        standing_mode: "office",
      }).kind,
    ).toBe("pm_office");
    expect(
      memoryPrincipal(assignmentActor, {
        scope: "standing",
        role_id: "pm",
        standing_mode: "ops",
      }).kind,
    ).toBe("agent");
    expect(
      memoryPrincipal(assignmentActor, { scope: "work_item", role_id: "pm" })
        .kind,
    ).toBe("agent");
    expect(memoryPrincipal({ kind: "human", project_id: "sensen" }).kind).toBe(
      "owner",
    );
  });

  test("Agents only propose, with sources and a reason", () => {
    expect(
      editMemory(empty, base(), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(0),
      }),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    for (const missing of [
      { sources: undefined },
      { sources: [] },
      { reason: undefined },
    ])
      expect(
        proposeMemoryChange(empty, base(missing), {
          project_id: "sensen",
          principal: agent,
          ids: ids(),
          now: at(0),
        }),
      ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
  });

  test("only PM Office reviews; the owner decides at either stage", () => {
    const { next, id } = propose(created(), { summary: "改" });
    for (const principal of [agent, owner, system])
      expect(
        reviewMemoryProposal(
          next,
          { revision_id: id, verdict: "accept" },
          { principal, now: at(3) },
        ),
      ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    for (const principal of [agent, pm, system])
      expect(
        decideMemoryAsOwner(
          next,
          { revision_id: id, verdict: "confirm" },
          { principal, now: at(3) },
        ),
      ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    const decided = apply(
      next,
      ok(
        decideMemoryAsOwner(
          next,
          { revision_id: id, verdict: "confirm" },
          { principal: owner, now: at(3) },
        ),
      ),
    );
    expect(currentMemoryRevision(decided)?.summary).toBe("改");
  });

  test("archive, restore, rollback and owner_confirm are the owner's", () => {
    const s = created();
    for (const principal of [agent, pm, system]) {
      expect(
        setMemoryRetired(s, true, { principal, now: at(1), reason: "旧" }).ok,
      ).toBe(false);
      expect(setMemoryOwnerConfirm(s, true, { principal, now: at(1) }).ok).toBe(
        false,
      );
    }
  });

  test("M1 opens the project layer only", () => {
    expect(validateMemoryScope("project").ok).toBe(true);
    for (const scope of ["global", "role", "employee"])
      expect(validateMemoryScope(scope)).toMatchObject({
        ok: false,
        error: { message: "当前只开放项目层记忆" },
      });
  });
});

describe("owner_confirm entries take effect only through the owner", () => {
  const guarded = () => created({ owner_confirm: true });

  test("PM approval forwards to the owner; the current revision is unchanged", () => {
    const s = guarded();
    expect(s.entry?.owner_confirm).toBe(true);
    const before = currentMemoryRevision(s)?.id;
    const { next, id } = propose(s, { summary: "改成赛璐璐" });
    const forwarded = apply(
      next,
      ok(
        reviewMemoryProposal(
          next,
          { revision_id: id, verdict: "accept" },
          { principal: pm, now: at(3) },
        ),
      ),
    );
    const pending = forwarded.revisions.find((r) => r.id === id);
    expect(pending).toMatchObject({
      status: "proposed",
      review_stage: "owner",
    });
    expect(pending?.owner_summary).toHaveLength(3);
    expect(currentMemoryRevision(forwarded)?.id).toBe(before);
    // PM cannot act again; the owner confirms.
    expect(
      reviewMemoryProposal(
        forwarded,
        { revision_id: id, verdict: "accept" },
        { principal: pm, now: at(4) },
      ).ok,
    ).toBe(false);
    const confirmed = apply(
      forwarded,
      ok(
        decideMemoryAsOwner(
          forwarded,
          { revision_id: id, verdict: "confirm" },
          { principal: owner, now: at(5) },
        ),
      ),
    );
    expect(currentMemoryRevision(confirmed)?.summary).toBe("改成赛璐璐");
  });

  test("PM's direct edit also waits for the owner; the host cannot write it", () => {
    const s = guarded();
    const plan = ok(
      editMemory(
        s,
        base({ summary: "PM 改", owner_summary: ["一", "二", "三"] }),
        { project_id: "sensen", principal: pm, ids: ids(), now: at(2) },
      ),
    );
    const next = apply(s, plan);
    expect(next.revisions.at(-1)).toMatchObject({
      status: "proposed",
      review_stage: "owner",
      owner_summary: ["一", "二", "三"],
    });
    expect(currentMemoryRevision(next)?.summary).toBe("低饱和水彩，暖色调");
    expect(
      editMemory(s, base({ summary: "主机改" }), {
        project_id: "sensen",
        principal: system,
        ids: ids(),
        now: at(2),
      }),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  });

  test("a plan confirming an owner_confirm revision by anyone else is refused", () => {
    const s = guarded();
    const { next, id } = propose(s, { summary: "x" });
    const proposal = next.revisions.find((r) => r.id === id);
    const current = currentMemoryRevision(next);
    if (!proposal || !current || !next.entry) throw new Error("setup");
    const forged: MemoryPlan = {
      entry: { ...next.entry, current_revision_id: id },
      entry_is_new: false,
      inserts: [],
      updates: [
        {
          ...proposal,
          status: "confirmed",
          review_stage: null,
          decided_by: {
            kind: "assignment",
            assignment_id: "A-1",
            role_id: "pm",
          },
        },
        { ...current, status: "superseded" },
      ],
      event: { type: "memory_proposal_reviewed", payload: {} },
      revision_id: id,
    };
    expect(checkMemoryPlan(next, forged)).toMatchObject({ ok: false });
  });

  test("only the owner sets owner_confirm; Agents may only ask for it on a new entry", () => {
    const s = created();
    expect(
      proposeMemoryChange(s, base({ owner_confirm: true }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(1),
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    const on = apply(
      s,
      ok(setMemoryOwnerConfirm(s, true, { principal: owner, now: at(1) })),
    );
    expect(on.entry?.owner_confirm).toBe(true);
    const { next } = propose(empty, { owner_confirm: true });
    expect(next.entry?.owner_confirm).toBe(true);
  });

  test("turning owner_confirm off sends owner-stage proposals back to PM", () => {
    const s = guarded();
    const { next, id } = propose(s, { summary: "y" });
    const forwarded = apply(
      next,
      ok(
        reviewMemoryProposal(
          next,
          { revision_id: id, verdict: "accept" },
          { principal: pm, now: at(3) },
        ),
      ),
    );
    const off = apply(
      forwarded,
      ok(
        setMemoryOwnerConfirm(forwarded, false, {
          principal: owner,
          now: at(4),
        }),
      ),
    );
    expect(off.revisions.find((r) => r.id === id)).toMatchObject({
      status: "proposed",
      review_stage: "pm",
      owner_summary: null,
    });
  });
});

describe("a proposal overtaken by another change turns stale", () => {
  test("an owner's edit stales every open proposal", () => {
    let s = created();
    const a = propose(s, { summary: "A" });
    const b = propose(a.next, { summary: "B" }, pm, 2);
    s = apply(
      b.next,
      ok(
        editMemory(b.next, base({ summary: "人改" }), {
          project_id: "sensen",
          principal: owner,
          ids: ids(),
          now: at(3),
        }),
      ),
    );
    expect(s.revisions.find((r) => r.id === a.id)?.status).toBe("stale");
    expect(s.revisions.find((r) => r.id === b.id)?.status).toBe("stale");
    expect(
      reviewMemoryProposal(
        s,
        { revision_id: a.id, verdict: "accept" },
        { principal: pm, now: at(4) },
      ),
    ).toMatchObject({ ok: false, error: { code: "stale_target" } });
  });

  test("approving one proposal stales its sibling", () => {
    const a = propose(created(), { summary: "A" });
    const b = propose(a.next, { summary: "B" }, agent, 2);
    const s = apply(
      b.next,
      ok(
        reviewMemoryProposal(
          b.next,
          { revision_id: a.id, verdict: "accept" },
          { principal: pm, now: at(3) },
        ),
      ),
    );
    expect(s.revisions.find((r) => r.id === b.id)?.status).toBe("stale");
    expect(
      decideMemoryAsOwner(
        s,
        { revision_id: b.id, verdict: "confirm" },
        { principal: owner, now: at(4) },
      ),
    ).toMatchObject({ ok: false, error: { code: "stale_target" } });
  });

  test("archiving stales open proposals; restoring brings the last content back", () => {
    const a = propose(created(), { summary: "A" });
    const archived = apply(
      a.next,
      ok(
        setMemoryRetired(a.next, true, {
          principal: owner,
          now: at(2),
          reason: "设计已作废",
        }),
      ),
    );
    expect(archived.entry).toMatchObject({
      status: "retired",
      retired_reason: "设计已作废",
    });
    expect(archived.revisions.find((r) => r.id === a.id)?.status).toBe("stale");
    expect(
      proposeMemoryChange(archived, base({ summary: "B" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(3),
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    const restored = apply(
      archived,
      ok(setMemoryRetired(archived, false, { principal: owner, now: at(4) })),
    );
    expect(restored.entry?.status).toBe("active");
    expect(currentMemoryRevision(restored)?.summary).toBe("低饱和水彩，暖色调");
  });
});

describe("fact entries only grow", () => {
  const fact = () => created({ kind: "fact", body: "v1.0 出包：2026-12-01" });

  test("an append is accepted, a rewrite is refused", () => {
    const s = fact();
    const appended = propose(s, {
      kind: "fact",
      body: "v1.0 出包：2026-12-01\nv1.1 出包：2026-12-03",
    });
    expect(appended.next.revisions.at(-1)?.status).toBe("proposed");
    expect(
      proposeMemoryChange(s, base({ kind: "fact", body: "改写" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(2),
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    expect(
      editMemory(s, base({ kind: "fact", body: "人也不能改写" }), {
        project_id: "sensen",
        principal: owner,
        ids: ids(),
        now: at(2),
      }).ok,
    ).toBe(false);
  });

  test("a fact entry cannot roll back, and the kind never changes", () => {
    let s = fact();
    s = apply(
      s,
      ok(
        editMemory(
          s,
          base({ kind: "fact", body: "v1.0 出包：2026-12-01\n补" }),
          {
            project_id: "sensen",
            principal: owner,
            ids: ids(),
            now: at(1),
          },
        ),
      ),
    );
    const first = s.revisions[0]?.id as string;
    expect(
      rollbackMemory(
        s,
        { target_revision_id: first },
        { principal: owner, revision_id: "MR-r", now: at(2) },
      ),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    expect(
      proposeMemoryChange(s, base({ kind: "rule" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(2),
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
  });

  test("the checker catches a rewritten fact history", () => {
    const s = fact();
    const r1 = s.revisions[0];
    if (!r1 || !s.entry) throw new Error("setup");
    expect(
      memoryInvariantViolations({
        entry: { ...s.entry, current_revision_id: "MR-z" },
        revisions: [
          { ...r1, status: "superseded" },
          { ...r1, id: "MR-z", number: 2, body: "不同" },
        ],
      }),
    ).toContain("fact 条目 r2 没有保留 r1 的正文");
  });
});

describe("rollback writes a new revision", () => {
  test("the copy is a new confirmed revision; history stays", () => {
    let s = created({ assets: ["MA-1"] });
    s = apply(
      s,
      ok(
        editMemory(s, base({ summary: "新", assets: ["MA-2"] }), {
          project_id: "sensen",
          principal: owner,
          ids: ids(),
          now: at(1),
        }),
      ),
    );
    const [r1, r2] = s.revisions;
    if (!r1 || !r2) throw new Error("setup");
    // Only a once-effective (superseded) revision is a rollback target.
    expect(
      rollbackMemory(
        s,
        { target_revision_id: r2.id },
        { principal: owner, revision_id: "MR-r0", now: at(2) },
      ).ok,
    ).toBe(false);
    const rolled = apply(
      s,
      ok(
        rollbackMemory(
          s,
          { target_revision_id: r1.id },
          { principal: owner, revision_id: "MR-r1", now: at(2) },
        ),
      ),
    );
    expect(
      rolled.revisions.map((r) => [
        r.number,
        r.status,
        r.assets.map((a) => a.asset_id),
      ]),
    ).toEqual([
      [1, "superseded", ["MA-1"]],
      [2, "superseded", ["MA-2"]],
      [3, "confirmed", ["MA-1"]],
    ]);
    expect(currentMemoryRevision(rolled)).toMatchObject({
      rolled_back_from: r1.id,
      summary: r1.summary,
    });
  });
});

describe("content validation", () => {
  test("summary ≤300, body ≤8000, no credentials, inherit on update", () => {
    const limit = validateMemoryContent(
      {
        title: "t",
        summary: "x".repeat(MEMORY_SUMMARY_MAX_LENGTH + 1),
        body: "b",
      },
      undefined,
      { sourcesRequired: false },
    );
    expect(limit.ok).toBe(false);
    expect(
      validateMemoryContent(
        { title: "t", summary: "s", body: "x".repeat(8001) },
        undefined,
        { sourcesRequired: false },
      ).ok,
    ).toBe(false);
    const secret = validateMemoryContent(
      { title: "t", summary: "s", body: "password: hunter22" },
      undefined,
      { sourcesRequired: false },
    );
    expect(secret).toMatchObject({ ok: false });
    if (!secret.ok) expect(secret.error.message).not.toContain("hunter22");
    const first = ok(
      validateMemoryContent(
        {
          title: "t",
          summary: "s",
          body: "b",
          load: "pinned",
          applies_to: { roles: ["coder"], paths: ["godot/export"] },
        },
        undefined,
        { sourcesRequired: false },
      ),
    );
    const inherited = ok(
      validateMemoryContent({ summary: "s2", sources }, first, {
        sourcesRequired: true,
      }),
    );
    expect(inherited).toMatchObject({
      title: "t",
      summary: "s2",
      body: "b",
      load: "pinned",
      applies_to: { roles: ["coder"], paths: ["godot/export"] },
      sources,
    });
    expect(
      validateMemoryContent(
        {
          title: "t",
          summary: "s",
          body: "b",
          applies_to: { paths: ["/etc"] },
        },
        undefined,
        { sourcesRequired: false },
      ).ok,
    ).toBe(false);
  });
});

describe("plan.md additions", () => {
  test("keys group with /", () => {
    for (const key of ["art/palette", "release/version", "a.b_c-d"])
      expect(validateMemoryKey(key).ok).toBe(true);
    for (const key of ["/art", "art/", "art//x", "Art/x", "art/../x"])
      expect(validateMemoryKey(key).ok).toBe(false);
  });

  test("images carry a caption and 正例/反例/说明", () => {
    expect(
      ok(
        validateMemoryAssetRefs([
          "MA-1",
          { asset_id: "MA-2", caption: "崖壁断面", polarity: "negative" },
        ]),
      ),
    ).toEqual([
      { asset_id: "MA-1", caption: "", polarity: "neutral" },
      { asset_id: "MA-2", caption: "崖壁断面", polarity: "negative" },
    ]);
    expect(validateMemoryAssetRefs(["MA-1", "MA-1"]).ok).toBe(false);
    expect(
      validateMemoryAssetRefs([{ asset_id: "MA-1", polarity: "bad" }]).ok,
    ).toBe(false);
  });

  test("a retire proposal retires the entry once accepted, with its reason", () => {
    const s = created();
    expect(
      proposeMemoryChange(s, base({ change: "retire", summary: "x" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: at(1),
      }),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    const plan = ok(
      proposeMemoryChange(
        s,
        {
          scope: "project",
          scope_ref: "sensen",
          key: "art.style",
          change: "retire",
          sources,
          reason: "旧概念图已作废",
        },
        { project_id: "sensen", principal: agent, ids: ids(), now: at(1) },
      ),
    );
    const proposed = apply(s, plan);
    const retired = apply(
      proposed,
      ok(
        reviewMemoryProposal(
          proposed,
          { revision_id: plan.revision_id as string, verdict: "accept" },
          { principal: pm, now: at(2) },
        ),
      ),
    );
    expect(retired.entry).toMatchObject({
      status: "retired",
      retired_reason: "旧概念图已作废",
    });
    expect(currentMemoryRevision(retired)).toMatchObject({
      change: "retire",
      summary: "低饱和水彩，暖色调",
    });
    const restored = apply(
      retired,
      ok(setMemoryRetired(retired, false, { principal: owner, now: at(3) })),
    );
    expect(restored.entry).toMatchObject({
      status: "active",
      retired_reason: null,
    });
  });

  test("accept_with_edits: a new revision copies the proposal plus edits; the proposal is superseded", () => {
    const { next, id } = propose(created(), { summary: "Agent 版", body: "b" });
    const reviewed = apply(
      next,
      ok(
        reviewMemoryProposal(
          next,
          {
            revision_id: id,
            verdict: "accept_with_edits",
            edits: { summary: "PM 改过" },
          },
          { principal: pm, now: at(3), revision_id: "MR-edit" },
        ),
      ),
    );
    expect(reviewed.revisions.map((r) => [r.id, r.status])).toEqual([
      [expect.any(String), "superseded"],
      [id, "superseded"],
      ["MR-edit", "confirmed"],
    ]);
    expect(currentMemoryRevision(reviewed)).toMatchObject({
      summary: "PM 改过",
      body: "b",
      edited_from: id,
      sources,
    });
    const original = reviewed.revisions.find((r) => r.id === id);
    if (!original) throw new Error("setup");
    // The replaced proposal never took effect: no rollback to it.
    expect(
      rollbackMemory(
        reviewed,
        { target_revision_id: id },
        { principal: owner, revision_id: "MR-rb", now: at(4) },
      ),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    // Without edits it is refused.
    const again = propose(reviewed, { summary: "再提" }, agent, 5);
    expect(
      reviewMemoryProposal(
        again.next,
        { revision_id: again.id, verdict: "accept_with_edits" },
        { principal: pm, now: at(6), revision_id: "MR-e2" },
      ).ok,
    ).toBe(false);
  });

  test("accept_with_edits on an owner_confirm entry waits for the owner", () => {
    const { next, id } = propose(created({ owner_confirm: true }), {
      summary: "A",
    });
    const reviewed = apply(
      next,
      ok(
        reviewMemoryProposal(
          next,
          {
            revision_id: id,
            verdict: "accept_with_edits",
            edits: { summary: "A'" },
          },
          { principal: pm, now: at(3), revision_id: "MR-e" },
        ),
      ),
    );
    expect(reviewed.revisions.find((r) => r.id === "MR-e")).toMatchObject({
      status: "proposed",
      review_stage: "owner",
    });
    expect(currentMemoryRevision(reviewed)?.summary).toBe("低饱和水彩，暖色调");
  });
});
