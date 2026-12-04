import { describe, expect, test } from "vitest";
import {
  applyMemoryPlan,
  editMemory,
  type MemoryListItem,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemorySnapshot,
  type MemorySource,
  setMemoryRetired,
} from "./memory.js";
import {
  contradictingClaims,
  memoryRuleClaims,
} from "./memory-contradictions.js";
import {
  MEMORY_DRIFT_COMMITS_MAX,
  MEMORY_DRIFT_REMINDER_MAX,
  memoryDriftReminderBody,
  memoryDriftText,
  memoryRepoTargets,
  memorySourceDrift,
  memorySourceDrifted,
  parseMemoryRepoSource,
} from "./memory-drift.js";
import {
  memoryProjectConflicts,
  memoryRuleContradictions,
  mergeMemoryLayers,
} from "./memory-layers.js";
import type { MemoryLoadItem } from "./memory-load.js";

/**
 * C-884: layered memory M4. Which `repo:` sources are checked, how a Git
 * reading becomes a finding (changed / unknown commit / not on the
 * baseline), when an entry counts as waiting for review, and which rules of
 * one key group may contradict each other.
 */

const owner: MemoryPrincipal = { kind: "owner" };
const T0 = "2026-12-04T00:00:00.000Z";
const SHA = "c2f8e07d".padEnd(40, "0");
const HEAD = "a".repeat(40);
const empty: MemorySnapshot = { entry: undefined, revisions: [] };
let n = 0;

function ok<T>(
  result: { ok: true; value: T } | { ok: false; error: { message: string } },
): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

const input = (
  over: Partial<MemoryProposalInput> = {},
): MemoryProposalInput => ({
  scope: "project",
  scope_ref: "sensen",
  key: "art/overall",
  kind: "rule",
  title: "整体美术风格",
  summary: "低饱和、柔和描边",
  body: "见 README。",
  sources: [{ kind: "repo", ref: "repo:docs/design/README.md@c2f8e07d" }],
  reason: "所有者 12-04",
  ...over,
});

function edit(snapshot: MemorySnapshot, over: Partial<MemoryProposalInput>) {
  n += 1;
  return applyMemoryPlan(
    snapshot,
    ok(
      editMemory(snapshot, input(over), {
        project_id: "sensen",
        principal: owner,
        ids: { entry_id: "MEM-1", revision_id: `MR-${n}` },
        now: T0,
      }),
    ),
  );
}

function item(
  snapshot: MemorySnapshot,
  drift?: MemoryListItem["drift"],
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
    ...(drift ? { drift } : {}),
  };
}

const repo = (ref: string): MemorySource => ({ kind: "repo", ref });

describe("repo sources", () => {
  test("repo:<path>@<commit> and <path>@<commit> parse; the commit is lower-cased", () => {
    expect(parseMemoryRepoSource(repo("repo:docs/x.md@C2F8E07D"))).toEqual({
      ref: "repo:docs/x.md@C2F8E07D",
      path: "docs/x.md",
      commit: "c2f8e07d",
    });
    expect(parseMemoryRepoSource(repo("docs/设计/风格.md@c2f8e07"))?.path).toBe(
      "docs/设计/风格.md",
    );
    // A directory, and a leading ./
    expect(
      parseMemoryRepoSource(repo("repo:./docs/design/@c2f8e07"))?.path,
    ).toBe("docs/design");
    expect(parseMemoryRepoSource(repo(`repo:a@b@${SHA}`))?.path).toBe("a@b");
  });

  test("other kinds, no commit, short or non-hex commits and escaping paths are not checked", () => {
    for (const ref of [
      "repo:docs/x.md",
      "repo:docs/x.md@c2f8e0",
      "repo:docs/x.md@main",
      "repo:docs/x.md@HEAD~1",
      `repo:/etc/passwd@${SHA}`,
      `repo:../x@${SHA}`,
      `repo:docs/../../x@${SHA}`,
      `repo:docs//x@${SHA}`,
      `repo:docs/a\tb@${SHA}`,
      `repo:@${SHA}`,
      `repo:docs/x.md@${"f".repeat(65)}`,
    ])
      expect(parseMemoryRepoSource(repo(ref)), ref).toBeNull();
    expect(
      parseMemoryRepoSource({ kind: "card_entry", ref: `docs/x.md@${SHA}` }),
    ).toBeNull();
  });

  test("only effective entries' current revisions are targets, each ref once", () => {
    let s = edit(empty, {
      sources: [
        repo("repo:docs/b.md@c2f8e07d"),
        repo("repo:docs/a.md@c2f8e07d"),
        repo("repo:docs/a.md@c2f8e07d"),
        { kind: "decision", ref: "Q-154" },
        repo("repo:docs/c.md"),
      ],
    });
    const targets = memoryRepoTargets([item(s)]);
    expect(targets.map((t) => t.source.path)).toEqual([
      "docs/a.md",
      "docs/b.md",
    ]);
    expect(targets[0]).toMatchObject({
      key: "art/overall",
      revision: 1,
      revision_id: s.entry?.current_revision_id,
      title: "整体美术风格",
    });
    // A new revision replaces the old one's sources.
    s = edit(s, { sources: [repo(`repo:docs/a.md@${HEAD}`)] });
    expect(memoryRepoTargets([item(s)])).toMatchObject([
      { revision: 2, source: { commit: HEAD } },
    ]);
    // A retired entry is not checked.
    const retired = applyMemoryPlan(
      s,
      ok(
        setMemoryRetired(s, true, {
          principal: owner,
          now: T0,
          reason: "不再适用",
        }),
      ),
    );
    expect(memoryRepoTargets([item(retired)])).toEqual([]);
  });
});

describe("findings", () => {
  const s = edit(empty, {});
  const [target] = memoryRepoTargets([item(s)]);
  if (!target) throw new Error("no target");
  const baseline = { branch: "main", sha: HEAD };

  test("commits touching the path since the cited commit: changed, newest first", () => {
    const drift = memorySourceDrift(
      target,
      { status: "checked", commits: ["1".repeat(40), "2".repeat(40)] },
      baseline,
      T0,
    );
    expect(drift).toEqual({
      entry_id: target.entry_id,
      revision_id: target.revision_id,
      source_ref: "repo:docs/design/README.md@c2f8e07d",
      path: "docs/design/README.md",
      commit: "c2f8e07d",
      reason: "changed",
      latest_commit: "1".repeat(40),
      commits: 2,
      baseline_branch: "main",
      baseline_sha: HEAD,
      detected_at: T0,
    });
    expect(memoryDriftText(drift as NonNullable<typeof drift>)).toBe(
      "docs/design/README.md 在 main 上有 2 个新提交（最新 111111111111，引用 @c2f8e07d）",
    );
  });

  test("no newer commit: the source holds", () => {
    expect(
      memorySourceDrift(
        target,
        { status: "checked", commits: [] },
        baseline,
        T0,
      ),
    ).toBeNull();
  });

  test("a commit that cannot be compared still waits for review", () => {
    for (const status of ["unknown_commit", "not_on_baseline"] as const) {
      const drift = memorySourceDrift(target, { status }, baseline, T0);
      expect(drift).toMatchObject({
        reason: status,
        latest_commit: null,
        commits: 0,
      });
    }
    expect(
      memoryDriftText(
        memorySourceDrift(
          target,
          { status: "not_on_baseline" },
          baseline,
          T0,
        ) as never,
      ),
    ).toBe("docs/design/README.md@c2f8e07d 的提交不在 main 上，无法核对");
  });

  test("the commit count is capped", () => {
    const many = Array.from({ length: MEMORY_DRIFT_COMMITS_MAX }, (_, i) =>
      i.toString(16).padStart(40, "0"),
    );
    const drift = memorySourceDrift(
      target,
      { status: "checked", commits: many },
      baseline,
      T0,
    );
    expect(memoryDriftText(drift as never)).toContain(
      `${MEMORY_DRIFT_COMMITS_MAX}+ 个新提交`,
    );
  });

  test("an entry waits for review only while the finding is about its current revision", () => {
    const drift = memorySourceDrift(
      target,
      { status: "checked", commits: ["1".repeat(40)] },
      baseline,
      T0,
    );
    if (!drift) throw new Error("no drift");
    expect(memorySourceDrifted(item(s, [drift]))).toBe(true);
    expect(memorySourceDrifted(item(s))).toBe(false);
    const edited = edit(s, { summary: "按新 README 更新" });
    expect(memorySourceDrifted(item(edited, [drift]))).toBe(false);
  });

  test("the reminder names each source and counts the rest", () => {
    const drift = memorySourceDrift(
      target,
      { status: "checked", commits: ["1".repeat(40)] },
      baseline,
      T0,
    );
    if (!drift) throw new Error("no drift");
    const found = Array.from({ length: MEMORY_DRIFT_REMINDER_MAX + 2 }, () => ({
      key: "art/overall",
      revision: 1,
      title: "整体美术风格",
      drift,
    }));
    const body = memoryDriftReminderBody(found);
    expect(body.split("\n")[0]).toContain("请 PM Office 复核");
    expect(body).toContain(
      "- art/overall r1「整体美术风格」：docs/design/README.md 在 main 上有 1 个新提交",
    );
    expect(body.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(
      MEMORY_DRIFT_REMINDER_MAX,
    );
    expect(body).toContain("另有 2 条未列出");
  });
});

const none = { roles: [], capabilities: [], tags: [], paths: [] };
const rule = (
  key: string,
  summary: string,
  over: Partial<MemoryLoadItem> = {},
): MemoryLoadItem => ({
  entry_id: `MEM-${key}`,
  key,
  kind: "rule",
  revision: 1,
  title: key,
  summary,
  load: "pinned",
  applies_to: none,
  ...over,
});

describe("rules that may contradict", () => {
  test("claims: requirements with polarity, settings with values", () => {
    expect(
      memoryRuleClaims("地块边缘必须描边；不要用纯黑。主色：暖灰"),
    ).toEqual([
      {
        subject: "地块边缘",
        object: "描边",
        polarity: "must",
        text: "地块边缘必须描边",
      },
      {
        subject: "",
        object: "用纯黑",
        polarity: "must_not",
        text: "不要用纯黑",
      },
      { subject: "主色", value: "暖灰", text: "主色：暖灰" },
    ]);
    // Longer markers win: 不需要 is not 需要.
    expect(memoryRuleClaims("不需要描边")[0]?.polarity).toBe("must_not");
    expect(memoryRuleClaims("Never use pure black")[0]).toMatchObject({
      polarity: "must_not",
      object: "usepureblack",
    });
    // No known shape: nothing to compare.
    expect(memoryRuleClaims("低饱和，柔和")).toEqual([]);
    // 因为 is not a setting (one-character subject).
    expect(memoryRuleClaims("因为光照偏暖")).toEqual([]);
  });

  test("opposite requirements and different settings contradict; agreeing ones do not", () => {
    const pairs: [string, string, boolean][] = [
      ["地块边缘必须描边", "地块边缘不要描边", true],
      ["必须描边", "地块边缘禁止描边", true],
      ["地块边缘必须描边", "水面不要描边", false],
      ["地块边缘必须描边", "地块边缘必须描边", false],
      ["主色为暖灰", "主色为冷灰", true],
      ["主色：暖灰", "主色 = 暖灰", false],
      ["主色为暖灰", "辅色为冷灰", false],
      ["versionCode 采用 YYYYMMDDNN", "versionCode：递增整数", true],
      ["must use outlines", "never use outlines", true],
    ];
    for (const [a, b, expected] of pairs)
      expect(
        contradictingClaims(memoryRuleClaims(a), memoryRuleClaims(b)) !== null,
        `${a} / ${b}`,
      ).toBe(expected);
  });

  test("only rules of one key group, for overlapping roles, are compared", () => {
    const conflicts = memoryRuleContradictions([
      rule("art/edge", "地块边缘必须描边"),
      rule("art/cliff", "地块边缘不要描边", { revision: 2 }),
      // Another group, a reference, a key without a group: not compared.
      rule("ui/edge", "地块边缘不要描边"),
      rule("art/note", "地块边缘不要描边", { kind: "reference" }),
      rule("edge", "地块边缘不要描边"),
      // Disjoint roles never meet.
      rule("art/3d", "地块边缘不要描边", {
        applies_to: { ...none, roles: ["artist_3d"] },
      }),
      rule("art/ui", "地块边缘必须描边", {
        applies_to: { ...none, roles: ["ui_designer"] },
      }),
    ]);
    expect(conflicts.map((c) => [c.key, c.against_key])).toEqual([
      ["art/3d", "art/edge"],
      ["art/cliff", "art/edge"],
      ["art/cliff", "art/ui"],
    ]);
    expect(conflicts[1]).toMatchObject({
      kind: "rule_contradiction",
      layer: "project",
      revision: 2,
      against_layer: "project",
      against_kind: "rule",
      against_revision: 1,
      line: "规则可能矛盾：art/cliff r2 与 art/edge r1（“地块边缘不要描边” / “地块边缘必须描边”），请核对",
    });
  });

  test("across layers the merge reports it, both rules stay loaded and PM Office sees it once", () => {
    const merged = mergeMemoryLayers({
      project: [rule("release/version", "versionName 为 0.4.x")],
      global: [rule("release/naming", "versionName 为 1.x")],
    });
    expect(merged.items.map((i) => i.key)).toEqual([
      "release/version",
      "release/naming",
    ]);
    expect(merged.conflicts).toMatchObject([
      {
        kind: "rule_contradiction",
        key: "release/version",
        against_key: "release/naming",
        against_layer: "global",
        line: "规则可能矛盾：release/version r1 与 release/naming r1（全局层）（“versionName 为 0.4.x” / “versionName 为 1.x”），请核对",
      },
    ]);
    // Employee notes are reference only: never compared.
    expect(
      mergeMemoryLayers({
        project: [rule("art/edge", "必须描边")],
        employee: [rule("art/mine", "不要描边", { layer: "employee" })],
      }).conflicts,
    ).toEqual([]);
  });

  test("memoryProjectConflicts lists a contradiction once over every role's merge", () => {
    const listed = (key: string, summary: string): MemoryListItem => {
      const s = edit(empty, {
        key,
        summary,
        sources: [{ kind: "quote", ref: "x" }],
      });
      return item(s);
    };
    const conflicts = memoryProjectConflicts({
      project: [
        listed("art/edge", "必须描边"),
        listed("art/cliff", "不要描边"),
      ],
      global: [],
      roles: new Map([
        ["coder", []],
        ["designer", []],
      ]),
      employees: [],
    });
    expect(
      conflicts.filter((c) => c.kind === "rule_contradiction"),
    ).toHaveLength(1);
  });
});
