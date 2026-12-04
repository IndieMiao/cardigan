import { describe, expect, test } from "vitest";
import type { Decision } from "./entities.js";
import {
  applyMemoryPlan,
  checkMemoryInvariants,
  checkMemoryPlan,
  editMemory,
  MEMORY_BODY_MAX_LENGTH,
  type MemoryListItem,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemorySnapshot,
  ownerDelegationOf,
  proposeMemoryChange,
  reviewMemoryProposal,
} from "./memory.js";
import {
  appendMemoryLedgerBody,
  type MemoryLedgerRecord,
  memoryDecisionReminderBody,
  memoryEntriesForDecision,
  memoryKeyGroup,
  memoryLastUsed,
  memoryLedgerContent,
  memoryLedgerKey,
  memoryLedgerLine,
  memoryLedgerSources,
  memoryLongUnused,
  memoryReviewDue,
} from "./memory-governance.js";

/**
 * C-882: layered memory M2. Which memory a decision touches, the review
 * queues (due, long unused), the owner's per-group delegation of
 * `owner_confirm` to PM Office (and that nothing else gets through the
 * owner-only rule), and the ledger lines the host appends.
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

let n = 0;
const ids = () => {
  n += 1;
  return { entry_id: "MEM-1", revision_id: `MR-${n}` };
};
const T0 = "2026-12-04T00:00:00.000Z";
const empty: MemorySnapshot = { entry: undefined, revisions: [] };

function ok<T>(
  result: { ok: true; value: T } | { ok: false; error: { message: string } },
): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function apply(
  snapshot: MemorySnapshot,
  plan: MemoryPlan,
  owner_delegations: readonly string[] = [],
): MemorySnapshot {
  const checked = checkMemoryPlan(snapshot, plan, { owner_delegations });
  if (!checked.ok) throw new Error(checked.error.message);
  const next = applyMemoryPlan(snapshot, plan);
  const invariants = checkMemoryInvariants(next);
  if (!invariants.ok) throw new Error(invariants.error.message);
  return next;
}

const input = (
  over: Partial<MemoryProposalInput> = {},
): MemoryProposalInput => ({
  scope: "project",
  scope_ref: "sensen",
  key: "release/version",
  kind: "rule",
  title: "版本号",
  summary: "versionName 0.4.x 最后发过的号 +1",
  body: "升 0.5 由所有者定。",
  sources: [{ kind: "decision", ref: "Q-337" }],
  reason: "所有者 12-04",
  ...over,
});

function ownerConfirmed(key = "release/version"): MemorySnapshot {
  return apply(
    empty,
    ok(
      editMemory(empty, input({ key, owner_confirm: true }), {
        project_id: "sensen",
        principal: owner,
        ids: ids(),
        now: T0,
      }),
    ),
  );
}

function item(
  snapshot: MemorySnapshot,
  usage?: MemoryListItem["usage"],
): MemoryListItem {
  const entry = snapshot.entry;
  if (!entry) throw new Error("no entry");
  return {
    entry,
    current:
      snapshot.revisions.find((r) => r.id === entry.current_revision_id) ??
      null,
    open_proposals: 0,
    owner_pending: 0,
    ...(usage ? { usage } : {}),
  };
}

describe("owner_confirm delegated by key group (C-882)", () => {
  test("without a delegation PM Office's acceptance still goes to the owner", () => {
    let s = ownerConfirmed();
    const proposed = ok(
      proposeMemoryChange(s, input({ summary: "0.4.13" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: T0,
      }),
    );
    s = apply(s, proposed);
    const plan = ok(
      reviewMemoryProposal(
        s,
        { revision_id: proposed.revision_id as string, verdict: "accept" },
        { principal: pm, now: T0, owner_delegations: ["art"] },
      ),
    );
    expect(plan.event.payload.outcome).toBe("forwarded_to_owner");
    s = apply(s, plan, ["art"]);
    expect(s.revisions.at(-1)?.review_stage).toBe("owner");
  });

  test("with the group delegated PM Office's acceptance takes effect and is marked", () => {
    let s = ownerConfirmed();
    const proposed = ok(
      proposeMemoryChange(s, input({ summary: "0.4.13" }), {
        project_id: "sensen",
        principal: agent,
        ids: ids(),
        now: T0,
      }),
    );
    s = apply(s, proposed);
    const plan = ok(
      reviewMemoryProposal(
        s,
        { revision_id: proposed.revision_id as string, verdict: "accept" },
        { principal: pm, now: T0, owner_delegations: ["release"] },
      ),
    );
    expect(plan.event.payload).toMatchObject({
      outcome: "confirmed",
      owner_delegation: "release",
    });
    s = apply(s, plan, ["release"]);
    const current = s.revisions.find(
      (r) => r.id === s.entry?.current_revision_id,
    );
    expect(current).toMatchObject({
      summary: "0.4.13",
      status: "confirmed",
      owner_delegation: "release",
      decided_by: { kind: "assignment", assignment_id: "A-1" },
    });
  });

  test("PM Office's direct edit under the delegation takes effect too", () => {
    let s = ownerConfirmed();
    const plan = ok(
      editMemory(s, input({ summary: "0.4.14" }), {
        project_id: "sensen",
        principal: pm,
        ids: ids(),
        now: T0,
        owner_delegations: ["release"],
      }),
    );
    expect(plan.event.payload).toMatchObject({ outcome: "confirmed" });
    s = apply(s, plan, ["release"]);
    expect(s.revisions.at(-1)?.owner_delegation).toBe("release");
  });

  test("the commit check refuses a delegated confirmation once the delegation is gone", () => {
    const s = ownerConfirmed();
    const plan = ok(
      editMemory(s, input({ summary: "0.4.14" }), {
        project_id: "sensen",
        principal: pm,
        ids: ids(),
        now: T0,
        owner_delegations: ["release"],
      }),
    );
    const refused = checkMemoryPlan(s, plan, { owner_delegations: [] });
    expect(refused.ok).toBe(false);
    expect(checkMemoryPlan(s, plan, { owner_delegations: ["art"] }).ok).toBe(
      false,
    );
  });

  test("the host and Agents never get through, delegated or not", () => {
    const s = ownerConfirmed();
    const host = editMemory(s, input({ summary: "x" }), {
      project_id: "sensen",
      principal: system,
      ids: ids(),
      now: T0,
      owner_delegations: ["release"],
    });
    expect(host.ok).toBe(false);
    const viaAgent = editMemory(s, input({ summary: "x" }), {
      project_id: "sensen",
      principal: agent,
      ids: ids(),
      now: T0,
      owner_delegations: ["release"],
    });
    expect(viaAgent.ok).toBe(false);
    // A forged plan from a human-less writer with a made-up mark fails too.
    const plan = ok(
      editMemory(s, input({ summary: "y" }), {
        project_id: "sensen",
        principal: pm,
        ids: ids(),
        now: T0,
        owner_delegations: ["release"],
      }),
    );
    const forged: MemoryPlan = {
      ...plan,
      inserts: plan.inserts.map((r) => ({
        ...r,
        decided_by: { kind: "system" },
      })),
    };
    expect(
      checkMemoryPlan(s, forged, { owner_delegations: ["release"] }).ok,
    ).toBe(false);
  });

  test("keys without a group are never delegated", () => {
    const s = ownerConfirmed("style");
    expect(ownerDelegationOf(s.entry as never, ["style"])).toBeUndefined();
    const plan = ok(
      editMemory(s, input({ key: "style", summary: "z" }), {
        project_id: "sensen",
        principal: pm,
        ids: ids(),
        now: T0,
        owner_delegations: ["style"],
      }),
    );
    expect(plan.event.payload.outcome).toBe("forwarded_to_owner");
  });
});

const decision = (over: Partial<Decision> = {}): Decision =>
  ({
    id: "Q-500",
    key: "Q-500",
    kind: "choose",
    card_id: "C-21",
    raised_by: "assignment:A-9",
    question: "请你确认：色板改用暖灰",
    context: "现有色板偏冷。",
    options: [
      { key: "warm", description: "改暖灰", impact: "地块边缘一起改" },
      { key: "keep", description: "不改", impact: "无" },
    ],
    recommended: "warm",
    affected_cards: [],
    affected_work_items: [],
    blocking: false,
    decider: "human",
    doc_refs: [],
    status: "resolved",
    resolution: {
      option: "warm",
      rationale: "按建议",
      resolved_by: "human",
      via: "needs_you",
      raw_quote: "",
      via_chain: [],
      at: T0,
    },
    ...over,
  }) as Decision;

function entryWith(
  key: string,
  sources: MemoryProposalInput["sources"],
): MemoryListItem {
  return item(
    apply(
      empty,
      ok(
        editMemory(empty, input({ key, sources }), {
          project_id: "sensen",
          principal: owner,
          ids: ids(),
          now: T0,
        }),
      ),
    ),
  );
}

describe("decisions that touch memory (C-882)", () => {
  const palette = entryWith("art/palette", [
    { kind: "card_entry", ref: "C-21#12" },
  ]);
  const cliff = entryWith("art/cliff", [{ kind: "card_entry", ref: "C-16#3" }]);
  const version = entryWith("release/version", [
    { kind: "decision", ref: "Q-337" },
  ]);
  const naming = entryWith("release/artifact-naming", [
    { kind: "quote", ref: "所有者 12-03" },
  ]);
  const items = [palette, cliff, version, naming];

  test("a source citing the decision's card or an affected card matches", () => {
    const { matches } = memoryEntriesForDecision(decision(), items);
    expect(matches.map((m) => m.key)).toEqual(["art/palette"]);
    expect(matches[0]?.reasons).toEqual(["来源引用 C-21#12"]);
    const { card_id: _card, ...projectWide } = decision({
      affected_cards: ["C-16" as never],
    });
    const affected = memoryEntriesForDecision(projectWide as Decision, items);
    expect(affected.matches.map((m) => m.key)).toEqual(["art/cliff"]);
  });

  test("a source citing the decision itself or the one it amends matches", () => {
    const amending = memoryEntriesForDecision(
      decision({
        id: "Q-600" as never,
        card_id: "C-99" as never,
        amends: "Q-337" as never,
      }),
      items,
    );
    expect(amending.matches.map((m) => m.key)).toEqual(["release/version"]);
    expect(amending.matches[0]?.reasons).toEqual(["来源引用 Q-337"]);
  });

  test("naming a key or a group in the decision text matches", () => {
    const byKey = memoryEntriesForDecision(
      decision({
        card_id: "C-99" as never,
        context: "外发路径按 release/artifact-naming 的规则。",
      }),
      items,
    );
    expect(byKey.matches.map((m) => m.key)).toEqual([
      "release/artifact-naming",
    ]);
    expect(byKey.matches[0]?.reasons).toEqual([
      "拍板提到 release/artifact-naming",
    ]);
    const byGroup = memoryEntriesForDecision(
      decision({
        card_id: "C-99" as never,
        question: "请你确认：art/ 下的规则整体换风格",
      }),
      items,
    );
    expect(byGroup.matches.map((m) => m.key)).toEqual([
      "art/cliff",
      "art/palette",
    ]);
    const star = memoryEntriesForDecision(
      decision({ card_id: "C-99" as never, context: "影响 release/* 全部" }),
      items,
    );
    expect(star.matches.map((m) => m.key)).toEqual([
      "release/artifact-naming",
      "release/version",
    ]);
  });

  test("look-alike words do not match", () => {
    const none = memoryEntriesForDecision(
      decision({
        card_id: "C-99" as never,
        context:
          "prerelease/version 不相干；release/versions 也不是；C-210 不是 C-21。",
      }),
      items,
    );
    expect(none.matches).toEqual([]);
  });

  test("retired entries and pending entries never match; the list is capped", () => {
    const retired: MemoryListItem = {
      ...palette,
      entry: { ...palette.entry, status: "retired", retired_reason: "旧" },
    };
    expect(memoryEntriesForDecision(decision(), [retired]).matches).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) =>
      entryWith(`art/e${String(i).padStart(2, "0")}`, [
        { kind: "card_entry", ref: "C-21" },
      ]),
    );
    const capped = memoryEntriesForDecision(decision(), many, 10);
    expect(capped.matches).toHaveLength(10);
    expect(capped.omitted).toBe(2);
    const body = memoryDecisionReminderBody(
      decision(),
      capped.matches,
      capped.omitted,
    );
    expect(body).toContain("拍板 Q-500 已有结论（warm）");
    expect(body).toContain("- art/e00 r1「版本号」：来源引用 C-21");
    expect(body).toContain("另有 2 条");
  });
});

describe("review queues and usage (C-882)", () => {
  const usage = (
    last_get_at: string | null,
    last_injected_at: string | null,
  ) => ({
    gets: last_get_at ? 1 : 0,
    injections: last_injected_at ? 1 : 0,
    last_get_at,
    last_injected_at,
  });

  test("the last use is the later of read and injection", () => {
    expect(memoryLastUsed(undefined)).toBeNull();
    expect(
      memoryLastUsed(usage("2026-01-02T00:00:00Z", "2026-01-05T00:00:00Z")),
    ).toBe("2026-01-05T00:00:00Z");
  });

  test("long unused counts from the later of last use and last change", () => {
    const fresh = item(created(), usage(null, null));
    expect(memoryLongUnused(fresh, "2027-01-30T00:00:00.000Z", 60)).toBe(false);
    expect(memoryLongUnused(fresh, "2027-02-02T00:00:00.000Z", 60)).toBe(true);
    const used = item(created(), usage("2027-01-20T00:00:00.000Z", null));
    expect(memoryLongUnused(used, "2027-02-02T00:00:00.000Z", 60)).toBe(false);
    // Ledgers are read rarely on purpose; retired entries are done with.
    const fact = item(created("release/ledger", "fact"));
    expect(memoryLongUnused(fact, "2030-01-01T00:00:00.000Z")).toBe(false);
  });

  test("review is due on and after review_after", () => {
    const due = item(
      apply(
        empty,
        ok(
          editMemory(empty, input({ review_after: "2026-12-10" }), {
            project_id: "sensen",
            principal: owner,
            ids: ids(),
            now: T0,
          }),
        ),
      ),
    );
    expect(memoryReviewDue(due, "2026-12-09")).toBe(false);
    expect(memoryReviewDue(due, "2026-12-10")).toBe(true);
  });

  function created(key = "art/palette", kind = "rule"): MemorySnapshot {
    // Created on 2026-12-04; 60 days later is 2027-02-02.
    return apply(
      empty,
      ok(
        editMemory(empty, input({ key, kind }), {
          project_id: "sensen",
          principal: owner,
          ids: ids(),
          now: T0,
        }),
      ),
    );
  }
});

describe("ledger lines (C-882)", () => {
  const publication: MemoryLedgerRecord = {
    source: "publication",
    event_id: "E-1",
    entry_ref: "C-29#40",
    at: "2026-12-04T10:12:05.000Z",
    decision_id: "Q-337",
    attachment_id: "attachment-9",
    version: "0.4.13",
    version_code: 2026120401,
    url: "https://example.invalid/sensen/0.4.13-abcdef012345/app.apk",
    sha256: "a".repeat(64),
    source_commit: "b".repeat(40),
  };

  test("a publication line names version, code, digests, URL and its record", () => {
    expect(memoryLedgerLine(publication)).toBe(
      `- 2026-12-04 10:12 UTC 外发 0.4.13（versionCode 2026120401）· 签后 SHA-256 ${"a".repeat(64)} · 源提交 ${"b".repeat(40)} · https://example.invalid/sensen/0.4.13-abcdef012345/app.apk · 记录 C-29#40 · 授权 Q-337`,
    );
    expect(memoryLedgerLine({ ...publication, source_commit: null })).toContain(
      "源提交 未记录",
    );
    expect(memoryLedgerSources(publication)).toEqual([
      { kind: "card_entry", ref: "C-29#40" },
      { kind: "decision", ref: "Q-337" },
    ]);
  });

  test("a to-do line folds the result to one short line", () => {
    const line = memoryLedgerLine({
      source: "human_action",
      event_id: "E-2",
      entry_ref: "C-30#5",
      at: "2026-12-05T01:02:03.000Z",
      human_action_id: "H-7",
      result: `正式服已部署\n提交 ${"c".repeat(40)}`,
    });
    expect(line).toBe(
      `- 2026-12-05 01:02 UTC 待办 H-7 结项：正式服已部署 提交 ${"c".repeat(40)} · 记录 C-30#5`,
    );
  });

  test("lines only append; a full ledger continues under the next key", () => {
    const first = memoryLedgerLine(publication);
    expect(appendMemoryLedgerBody("", first)).toBe(first);
    const two = appendMemoryLedgerBody(first, first) as string;
    expect(two.startsWith(first)).toBe(true);
    expect(two.split("\n")).toHaveLength(2);
    const full = "x".repeat(MEMORY_BODY_MAX_LENGTH - 10);
    expect(appendMemoryLedgerBody(full, first)).toBeUndefined();
    expect(memoryLedgerKey("release/ledger", 1)).toBe("release/ledger");
    expect(memoryLedgerKey("release/ledger", 2)).toBe("release/ledger-2");
  });

  test("the host may start and extend a ledger; the content passes memory rules", () => {
    const line = memoryLedgerLine(publication);
    let s = apply(
      empty,
      ok(
        editMemory(
          empty,
          {
            scope: "project",
            scope_ref: "sensen",
            key: "release/ledger",
            ...memoryLedgerContent("release/ledger", 1, line, publication),
          },
          { project_id: "sensen", principal: system, ids: ids(), now: T0 },
        ),
      ),
    );
    expect(s.entry).toMatchObject({ kind: "fact", owner_confirm: false });
    const body = appendMemoryLedgerBody(
      s.revisions[0]?.body ?? "",
      line,
    ) as string;
    s = apply(
      s,
      ok(
        editMemory(
          s,
          {
            scope: "project",
            scope_ref: "sensen",
            key: "release/ledger",
            body,
            sources: memoryLedgerSources(publication),
            reason: "系统追加",
          },
          { project_id: "sensen", principal: system, ids: ids(), now: T0 },
        ),
      ),
    );
    expect(s.revisions.filter((r) => r.status === "confirmed")).toHaveLength(1);
    // Changing an existing line is still refused (fact only grows).
    const rewrite = editMemory(
      s,
      {
        scope: "project",
        scope_ref: "sensen",
        key: "release/ledger",
        body: "改写",
        reason: "x",
      },
      { project_id: "sensen", principal: system, ids: ids(), now: T0 },
    );
    expect(rewrite.ok).toBe(false);
  });

  test("key groups", () => {
    expect(memoryKeyGroup("release/ledger")).toBe("release");
    expect(memoryKeyGroup("style")).toBeNull();
  });
});
