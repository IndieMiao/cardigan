import { describe, expect, test } from "vitest";
import {
  applyMemoryPlan,
  checkMemoryInvariants,
  checkMemoryPlan,
  editMemory,
  MEMORY_EMPLOYEE_NOTES_MAX,
  MEMORY_EMPLOYEE_NOTES_MAX_CHARS,
  type MemoryEntry,
  type MemoryKind,
  type MemoryListItem,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemoryRevision,
  type MemorySnapshot,
  memoryInvariantViolations,
  memoryPrincipal,
  proposeMemoryChange,
  setMemoryOwnerConfirm,
  setMemoryRetired,
  validateMemoryScope,
  writeEmployeeNote,
} from "./memory.js";
import {
  freshMemoryConflicts,
  memoryProjectConflicts,
  mergeMemoryLayers,
  mergeMemoryLists,
} from "./memory-layers.js";
import {
  type MemoryLoadItem,
  memoryBriefing,
  memoryLaunchBriefing,
  memoryPinnedLine,
  selectMatchedMemory,
  selectPinnedMemory,
} from "./memory-load.js";

/**
 * C-883 (plan §8 M3): the role, global and employee layers. Merge order
 * project > role > global; a confirmed rule only yields to a more specific
 * rule; employee notes are reference only, never replace a confirmed entry,
 * and a clash is reported for PM Office.
 */

const none = { roles: [], capabilities: [], tags: [], paths: [] };

function item(
  key: string,
  overrides: Partial<MemoryLoadItem> = {},
): MemoryLoadItem {
  return {
    entry_id: `MEM-${key}-${overrides.layer ?? "project"}`,
    key,
    kind: "rule",
    revision: 1,
    title: key,
    summary: `${key} 摘要`,
    load: "pinned",
    applies_to: none,
    ...overrides,
  };
}

const keys = (items: readonly MemoryLoadItem[]) =>
  items.map((i) => `${i.layer}:${i.key}`);

describe("merge order: project > role > global", () => {
  test("the most specific layer wins a key; the others are listed as overridden", () => {
    const merged = mergeMemoryLayers({
      project: [item("release/version", { revision: 3 })],
      role: [item("release/version", { revision: 2 }), item("review/list")],
      global: [item("release/version"), item("review/list"), item("naming")],
    });
    expect(keys(merged.items)).toEqual([
      "project:release/version",
      "role:review/list",
      "global:naming",
    ]);
    expect(merged.overridden).toEqual([
      {
        key: "release/version",
        layer: "role",
        revision: 2,
        by_layer: "project",
      },
      {
        key: "release/version",
        layer: "global",
        revision: 1,
        by_layer: "project",
      },
      { key: "review/list", layer: "global", revision: 1, by_layer: "role" },
    ]);
    expect(merged.conflicts).toEqual([]);
  });

  test("a confirmed rule is replaced only by a more specific rule", () => {
    const kinds = (project: MemoryKind, role: MemoryKind, global: MemoryKind) =>
      mergeMemoryLayers({
        project: [item("k", { kind: project })],
        role: [item("k", { kind: role })],
        global: [item("k", { kind: global })],
      });
    // A reference in the project does not set aside the role's rule.
    const kept = kinds("reference", "rule", "rule");
    expect(keys(kept.items)).toEqual(["role:k"]);
    expect(kept.conflicts).toMatchObject([
      {
        kind: "rule_kept",
        key: "k",
        layer: "project",
        against_layer: "role",
        against_kind: "rule",
      },
    ]);
    expect(kept.overridden).toMatchObject([
      { layer: "global", by_layer: "role" },
    ]);
    expect(kept.conflicts[0]?.line).toBe(
      "层级冲突：项目层 k 不是规则，不能覆盖角色层已确认的规则，按规则加载，请核对",
    );
    // Without any rule, the most specific entry wins as usual.
    expect(keys(kinds("reference", "fact", "reference").items)).toEqual([
      "project:k",
    ]);
    // A project rule beats a global rule.
    expect(keys(kinds("rule", "reference", "rule").items)).toEqual([
      "project:k",
    ]);
  });

  test("a single layer keeps its key order (project memory alone is unchanged)", () => {
    const project = [item("b"), item("a"), item("c")];
    expect(mergeMemoryLayers({ project }).items.map((i) => i.key)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});

describe("employee notes", () => {
  test("a note never replaces a confirmed entry: it is not loaded and PM is told", () => {
    const merged = mergeMemoryLayers(
      {
        project: [item("release/version")],
        global: [item("naming", { kind: "reference" })],
        employee: [
          item("release/version", { kind: "reference", revision: 4 }),
          item("naming", { kind: "reference" }),
          item("my/tips", { kind: "reference" }),
        ],
      },
      "E-3",
    );
    expect(keys(merged.items)).toEqual([
      "project:release/version",
      "global:naming",
      "employee:my/tips",
    ]);
    expect(merged.conflicts.map((c) => c.line)).toEqual([
      "层级冲突：E-3 的员工笔记 naming 与全局层已确认的参考同键，笔记不加载，请核对后撤下或改键",
      "层级冲突：E-3 的员工笔记 release/version 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
    ]);
    expect(merged.conflicts[1]).toMatchObject({
      kind: "employee_note",
      layer: "employee",
      revision: 4,
      employee_id: "E-3",
      against_layer: "project",
      against_kind: "rule",
    });
  });

  test("notes load after the confirmed layers, so budgets cut notes first", () => {
    const merged = mergeMemoryLayers({
      employee: [item("a/note", { kind: "reference" })],
      global: [item("z/global")],
      project: [item("m/project")],
      role: [item("b/role")],
    });
    expect(keys(merged.items)).toEqual([
      "project:m/project",
      "role:b/role",
      "global:z/global",
      "employee:a/note",
    ]);
    const pinned = selectPinnedMemory(merged.items, "coder", {
      entries: 2,
      chars: 1500,
    });
    expect(pinned.selected.map((s) => s.key)).toEqual(["m/project", "b/role"]);
    expect(pinned.omitted).toBe(2);
  });
});

describe("what an Assignment loads", () => {
  test("pinned lines name their layer; project lines stay as before", () => {
    expect(memoryPinnedLine(item("a"))).toBe('- a r1："a 摘要"');
    expect(memoryPinnedLine(item("a", { layer: "project" }))).toBe(
      '- a r1："a 摘要"',
    );
    expect(memoryPinnedLine(item("a", { layer: "role" }))).toBe(
      '- a r1（角色层）："a 摘要"',
    );
    expect(memoryPinnedLine(item("a", { layer: "global" }))).toBe(
      '- a r1（全局层）："a 摘要"',
    );
    expect(memoryPinnedLine(item("a", { layer: "employee" }))).toBe(
      '- a r1（员工笔记）："a 摘要"',
    );
  });

  test("the launch counts each layer only when a layer besides the project's loads", () => {
    const alone = memoryLaunchBriefing([item("a"), item("b")], "coder");
    expect(alone.launch.layers).toBeUndefined();
    const merged = mergeMemoryLayers({
      project: [item("a")],
      role: [item("b")],
      employee: [item("c", { kind: "reference" })],
    });
    const { launch, seen } = memoryLaunchBriefing(merged.items, "coder");
    expect(launch.layers).toEqual({
      project: 1,
      role: 1,
      global: 0,
      employee: 1,
    });
    expect(launch.total).toBe(3);
    expect(seen.map((s) => s.key)).toEqual(["a", "b", "c"]);
  });

  test("on_match pushes and change notices carry the layer", () => {
    const merged = mergeMemoryLayers({
      global: [item("g", { load: "on_match" })],
      employee: [item("n", { kind: "reference", revision: 2 })],
    });
    const work = { role_id: "coder", capabilities: [], tags: [], paths: [] };
    expect(selectMatchedMemory(merged.items, work).selected).toMatchObject([
      { key: "g", layer: "global" },
    ]);
    const { briefing } = memoryBriefing(merged.items, "coder", work, [
      {
        entry_id: merged.items.find((i) => i.key === "n")?.entry_id ?? "",
        key: "n",
        revision: 1,
        channel: "pinned",
      },
    ]);
    expect(briefing.matched).toMatchObject([{ key: "g", layer: "global" }]);
    expect(briefing.updated).toMatchObject([
      {
        key: "n",
        layer: "employee",
        line: "记忆已更新：n r1 → r2（员工笔记）",
      },
    ]);
  });
});

// ------------------------------------------------- lists, project conflicts

function listed(
  key: string,
  scope: MemoryEntry["scope"],
  kind: MemoryKind = "rule",
): MemoryListItem {
  const revision = {
    id: `MR-${scope}-${key}`,
    entry_id: `MEM-${scope}-${key}`,
    number: 1,
    status: "confirmed",
    title: key,
    summary: key,
    body: "",
    assets: [],
    applies_to: none,
    load: "pinned",
    sources: [],
    review_after: null,
  } as unknown as MemoryRevision;
  return {
    entry: {
      id: revision.entry_id,
      project_id: "sensen",
      scope,
      scope_ref: "",
      key,
      kind,
      owner_confirm: false,
      status: "active",
      retired_reason: null,
      current_revision_id: revision.id,
      created_at: "",
      updated_at: "",
    },
    current: revision,
    open_proposals: 0,
    owner_pending: 0,
  };
}

describe("PM Office's conflict list", () => {
  test("covers every role layer and every employee's notes, once per line", () => {
    const conflicts = memoryProjectConflicts({
      project: [listed("ship", "project", "reference")],
      global: [listed("ship", "global")],
      roles: new Map([
        ["coder", [listed("ship", "role")]],
        ["reviewer", []],
      ]),
      employees: [
        {
          employee_id: "E-1",
          role_id: "coder",
          notes: [listed("ship", "employee", "reference")],
        },
        {
          employee_id: "E-2",
          role_id: "reviewer",
          notes: [listed("mine", "employee", "reference")],
        },
      ],
    });
    expect(conflicts.map((c) => c.line)).toEqual([
      "层级冲突：项目层 ship 不是规则，不能覆盖全局层已确认的规则，按规则加载，请核对",
      "层级冲突：项目层 ship 不是规则，不能覆盖角色层已确认的规则，按规则加载，请核对",
      "层级冲突：E-1 的员工笔记 ship 与角色层已确认的规则同键，笔记不加载，请核对后撤下或改键",
    ]);
  });

  test("mergeMemoryLists only loads active, confirmed entries of each layer", () => {
    const retired = listed("gone", "global");
    const merged = mergeMemoryLists({
      global: [{ ...retired, entry: { ...retired.entry, status: "retired" } }],
      role: [listed("kept", "role")],
    });
    expect(keys(merged.items)).toEqual(["role:kept"]);
  });

  test("each conflict is told once; a solved one that returns is told again", () => {
    const merged = mergeMemoryLayers(
      {
        project: [item("k")],
        employee: [item("k", { kind: "reference" })],
      },
      "E-1",
    );
    const first = freshMemoryConflicts(merged.conflicts, []);
    expect(first.fresh).toHaveLength(1);
    expect(freshMemoryConflicts(merged.conflicts, first.seen).fresh).toEqual(
      [],
    );
    const solved = freshMemoryConflicts([], first.seen);
    expect(solved.seen).toEqual([]);
    expect(
      freshMemoryConflicts(merged.conflicts, solved.seen).fresh,
    ).toHaveLength(1);
  });
});

// ------------------------------------------------- employee note writes

const at = (minute: number) =>
  `2026-12-04T00:${String(minute).padStart(2, "0")}:00.000Z`;
let n = 0;
const ids = () => {
  n += 1;
  return { entry_id: "MEM-9", revision_id: `MR-${n}` };
};
const empty: MemorySnapshot = { entry: undefined, revisions: [] };
const me: MemoryPrincipal = {
  kind: "agent",
  assignment_id: "A-2",
  role_id: "coder",
  employee_id: "E-1",
};
const other: MemoryPrincipal = { ...me, employee_id: "E-2" };
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-1",
  role_id: "pm",
  employee_id: "E-5",
};
const owner: MemoryPrincipal = { kind: "owner" };
const noUsage = { entries: 0, chars: 0 };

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

const note = (
  over: Partial<MemoryProposalInput> = {},
): MemoryProposalInput => ({
  scope: "employee",
  scope_ref: "E-1",
  key: "my/build",
  title: "本地构建",
  summary: "先 pnpm install 再 tsc -b",
  body: "",
  ...over,
});

function write(
  snapshot: MemorySnapshot,
  input: MemoryProposalInput,
  principal: MemoryPrincipal = me,
  usage = noUsage,
) {
  return writeEmployeeNote(snapshot, input, {
    project_id: "sensen",
    principal,
    ids: ids(),
    now: at(1),
    usage,
  });
}

describe("employee notes are written by the employee, without review", () => {
  test("the employee's note takes effect at once as a reference, authored with the employee", () => {
    const s = apply(empty, ok(write(empty, note())));
    expect(s.entry).toMatchObject({
      scope: "employee",
      scope_ref: "E-1",
      kind: "reference",
      status: "active",
      owner_confirm: false,
    });
    expect(s.revisions[0]).toMatchObject({
      status: "confirmed",
      author: { kind: "assignment", assignment_id: "A-2", employee_id: "E-1" },
      decided_by: { employee_id: "E-1" },
    });
    // A new revision of the same note, from another Assignment of the employee.
    const again = apply(
      s,
      ok(
        write(s, note({ summary: "改用 pnpm -r build" }), {
          ...me,
          assignment_id: "A-7",
        }),
      ),
    );
    expect(again.revisions.map((r) => r.status)).toEqual([
      "superseded",
      "confirmed",
    ]);
  });

  test("only the employee writes their notes; nothing without an employee", () => {
    expect(write(empty, note(), other)).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
    const { employee_id: _drop, ...anonymous } = me as {
      employee_id?: string;
    } & MemoryPrincipal;
    expect(write(empty, note(), anonymous as MemoryPrincipal)).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(write(empty, note(), owner)).toMatchObject({ ok: false });
    expect(
      write(empty, note({ scope: "project", scope_ref: "sensen" })),
    ).toMatchObject({
      ok: false,
    });
  });

  test("notes are reference only and never ask for the owner", () => {
    expect(write(empty, note({ kind: "rule" }))).toMatchObject({
      ok: false,
      error: { message: "员工笔记只能是参考类（reference），不能写成规则" },
    });
    expect(write(empty, note({ owner_confirm: true }))).toMatchObject({
      ok: false,
    });
    const s = apply(empty, ok(write(empty, note())));
    expect(
      setMemoryOwnerConfirm(s, true, { principal: owner, now: at(2) }),
    ).toMatchObject({ ok: false });
  });

  test("total count and characters are bounded per employee", () => {
    expect(
      write(empty, note(), me, {
        entries: MEMORY_EMPLOYEE_NOTES_MAX,
        chars: 0,
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    const s = apply(empty, ok(write(empty, note())));
    // Rewriting an active note does not count it twice.
    expect(
      write(s, note({ summary: "x" }), me, {
        entries: MEMORY_EMPLOYEE_NOTES_MAX - 1,
        chars: 0,
      }).ok,
    ).toBe(true);
    const size = [..."先 pnpm install 再 tsc -b"].length + [..."本地"].length;
    expect(
      write(empty, note({ body: "本地" }), me, {
        entries: 0,
        chars: MEMORY_EMPLOYEE_NOTES_MAX_CHARS - size + 1,
      }),
    ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
    expect(
      write(empty, note({ body: "本地" }), me, {
        entries: 0,
        chars: MEMORY_EMPLOYEE_NOTES_MAX_CHARS - size,
      }).ok,
    ).toBe(true);
  });

  test("the employee and PM Office take a note down; only the owner restores it", () => {
    const s = apply(empty, ok(write(empty, note())));
    const mine = apply(
      s,
      ok(
        write(s, {
          scope: "employee",
          scope_ref: "E-1",
          key: "my/build",
          change: "retire",
        }),
      ),
    );
    expect(mine.entry).toMatchObject({
      status: "retired",
      retired_reason: "员工撤下自己的笔记",
    });
    const byPm = apply(
      s,
      ok(
        setMemoryRetired(s, true, {
          principal: pm,
          now: at(3),
          reason: "与出包规则冲突",
        }),
      ),
    );
    expect(byPm.entry?.retired_reason).toBe("与出包规则冲突");
    expect(
      setMemoryRetired(s, true, { principal: other, now: at(3), reason: "x" }),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(
      setMemoryRetired(byPm, false, { principal: pm, now: at(4) }),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(
      setMemoryRetired(byPm, false, { principal: owner, now: at(4) }).ok,
    ).toBe(true);
  });

  test("PM Office still cannot retire project entries", () => {
    const project = apply(
      empty,
      ok(
        editMemory(
          empty,
          {
            scope: "project",
            scope_ref: "sensen",
            key: "art",
            kind: "rule",
            title: "t",
            summary: "s",
            body: "",
          },
          { project_id: "sensen", principal: owner, ids: ids(), now: at(0) },
        ),
      ),
    );
    expect(
      setMemoryRetired(project, true, {
        principal: pm,
        now: at(1),
        reason: "x",
      }),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  });

  test("the principal carries the Assignment's employee", () => {
    expect(
      memoryPrincipal(
        {
          kind: "assignment",
          project_id: "sensen",
          assignment_id: "A-2",
          role_id: "coder",
        } as never,
        { scope: "work_item", role_id: "coder", employee_id: "E-1" },
      ),
    ).toEqual(me);
  });
});

describe("who writes the role and global layers", () => {
  const shared = (scope: "role" | "global"): MemoryProposalInput => ({
    scope,
    scope_ref: scope === "role" ? "coder" : "",
    key: "review/checklist",
    kind: "rule",
    title: "审核清单",
    summary: "先跑 lint",
    body: "",
    sources: [{ kind: "quote", ref: "所有者" }],
    reason: "经验",
  });

  test("every layer is a valid scope now", () => {
    for (const scope of ["project", "role", "global", "employee"])
      expect(validateMemoryScope(scope).ok).toBe(true);
  });

  test("only the owner edits them; nobody proposes into them", () => {
    for (const scope of ["role", "global"] as const) {
      const context = { project_id: "*", ids: ids(), now: at(0) };
      const made = editMemory(empty, shared(scope), {
        ...context,
        principal: owner,
      });
      expect(made.ok).toBe(true);
      for (const principal of [pm, { kind: "system" } as MemoryPrincipal])
        expect(
          editMemory(empty, shared(scope), { ...context, principal }),
        ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      expect(
        proposeMemoryChange(empty, shared(scope), {
          ...context,
          principal: me,
        }),
      ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    }
  });

  test("a non-owner confirmation in a shared layer breaks the plan check", () => {
    const made = ok(
      editMemory(empty, shared("global"), {
        project_id: "*",
        principal: owner,
        ids: ids(),
        now: at(0),
      }),
    );
    const forged = {
      ...made,
      inserts: made.inserts.map((r) => ({
        ...r,
        decided_by: { kind: "system" as const },
      })),
    };
    expect(checkMemoryPlan(empty, forged).ok).toBe(false);
  });

  test("an employee note written by someone else breaks the plan check", () => {
    const plan = ok(write(empty, note()));
    const forged = {
      ...plan,
      inserts: plan.inserts.map((r) => ({
        ...r,
        decided_by: {
          kind: "assignment" as const,
          assignment_id: "A-9",
          role_id: "coder",
          employee_id: "E-2",
        },
      })),
    };
    expect(checkMemoryPlan(empty, forged).ok).toBe(false);
  });

  test("employee entries hold no proposals and stay reference", () => {
    const s = apply(empty, ok(write(empty, note())));
    const entry = s.entry as MemoryEntry;
    expect(
      memoryInvariantViolations({ ...s, entry: { ...entry, kind: "rule" } }),
    ).toContain("员工笔记只能是参考类");
    expect(
      proposeMemoryChange(
        s,
        { ...note(), reason: "x" },
        {
          project_id: "sensen",
          principal: me,
          ids: ids(),
          now: at(2),
        },
      ),
    ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  });
});
