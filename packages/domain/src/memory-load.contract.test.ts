import { describe, expect, test } from "vitest";
import type { MemoryListItem, MemoryRevision } from "./memory.js";
import {
  CAPABILITY_MEMORY_PREFIX,
  capabilityMemoryKey,
  capabilityNoteMemoryInput,
  capabilityTopicOfMemoryKey,
  condenseMemoryText,
  MEMORY_MATCH_MAX_ENTRIES,
  MEMORY_MATCH_SUMMARY_MAX,
  MEMORY_PINNED_MAX_CHARS,
  MEMORY_PINNED_MAX_ENTRIES,
  type MemoryLoadItem,
  type MemoryWorkContext,
  matchedMemoryFor,
  memoryBriefing,
  memoryBriefingEmpty,
  memoryLaunchBriefing,
  memoryLoadItems,
  memoryMatchesWork,
  memoryWorkContext,
  pinnedMemoryFor,
  selectMatchedMemory,
  selectPinnedMemory,
} from "./memory-load.js";

/**
 * C-881 plan §4: what memory reaches an Agent. Only active entries with a
 * confirmed current revision load; pinned ones go to the roles they apply
 * to; on_match ones to the work items they hit; changes are told once.
 */

const none = { roles: [], capabilities: [], tags: [], paths: [] };

function item(
  key: string,
  overrides: Partial<MemoryLoadItem> = {},
): MemoryLoadItem {
  return {
    entry_id: `MEM-${key}`,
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

const work = (
  overrides: Partial<MemoryWorkContext> = {},
): MemoryWorkContext => ({
  role_id: "coder",
  capabilities: [],
  tags: [],
  paths: [],
  ...overrides,
});

function listItem(
  key: string,
  status: "active" | "pending" | "retired",
  revisions: readonly Pick<MemoryRevision, "id" | "number" | "status">[],
  current: string | null,
): MemoryListItem {
  const full = revisions.map(
    (r) =>
      ({
        ...r,
        title: key,
        summary: `${key} r${r.number}`,
        body: "",
        assets: [],
        applies_to: none,
        load: "pinned",
        sources: [],
        review_after: null,
      }) as unknown as MemoryRevision,
  );
  return {
    entry: {
      id: `MEM-${key}`,
      project_id: "p",
      scope: "project",
      scope_ref: "p",
      key,
      kind: "rule",
      owner_confirm: false,
      status,
      retired_reason: null,
      current_revision_id: current,
      created_at: "",
      updated_at: "",
    },
    current: full.find((r) => r.id === current) ?? null,
    open_proposals: 0,
    owner_pending: 0,
  };
}

describe("memoryLoadItems: only active entries and their confirmed revision", () => {
  test("pending, retired and entries without a current revision never load", () => {
    const items = memoryLoadItems([
      listItem(
        "b/active",
        "active",
        [
          { id: "MR-1", number: 1, status: "superseded" },
          { id: "MR-2", number: 2, status: "confirmed" },
          { id: "MR-3", number: 3, status: "proposed" },
        ],
        "MR-2",
      ),
      listItem(
        "a/pending",
        "pending",
        [{ id: "MR-4", number: 1, status: "proposed" }],
        null,
      ),
      listItem(
        "c/retired",
        "retired",
        [{ id: "MR-5", number: 1, status: "confirmed" }],
        "MR-5",
      ),
    ]);
    expect(items.map((i) => [i.key, i.revision, i.summary])).toEqual([
      ["b/active", 2, "b/active r2"],
    ]);
  });
});

describe("pinned: by role, ordered by key", () => {
  test("empty roles admit every role; listed roles admit only themselves", () => {
    const items = [
      item("z/all"),
      item("a/designer", {
        applies_to: { ...none, roles: ["design_director"] },
      }),
      item("m/match", { load: "on_match" }),
      item("n/demand", { load: "on_demand" }),
    ];
    expect(pinnedMemoryFor(items, "coder").map((i) => i.key)).toEqual([
      "z/all",
    ]);
    expect(pinnedMemoryFor(items, "design_director").map((i) => i.key)).toEqual(
      ["a/designer", "z/all"],
    );
  });

  test("the launch lists pinned for the role, counts every active entry and records what it showed", () => {
    const items = [
      item("b/rule"),
      item("a/other", { applies_to: { ...none, roles: ["pm"] } }),
      item("c/match", { load: "on_match" }),
    ];
    const { launch, seen } = memoryLaunchBriefing(items, "coder");
    expect(launch.total).toBe(3);
    expect(launch.pinned.selected.map((p) => p.key)).toEqual(["b/rule"]);
    expect(seen).toEqual([
      { entry_id: "MEM-b/rule", key: "b/rule", revision: 1, channel: "pinned" },
    ]);
  });
});

describe("on_match: capability, tag, path and role", () => {
  const signing = { ...none, capabilities: ["android.sign"] };
  test("a declared capability, a tag or a path hits; nothing in common misses", () => {
    expect(
      memoryMatchesWork(signing, work({ capabilities: ["android.sign"] })),
    ).toBe(true);
    expect(
      memoryMatchesWork(signing, work({ capabilities: ["android.emulator"] })),
    ).toBe(false);
    expect(
      memoryMatchesWork({ ...none, tags: ["ui"] }, work({ tags: ["ui"] })),
    ).toBe(true);
    expect(
      memoryMatchesWork({ ...none, tags: ["ui"] }, work({ tags: ["release"] })),
    ).toBe(false);
    expect(
      memoryMatchesWork(
        { ...none, paths: ["art/**"] },
        work({ paths: ["art/tiles/a.png"] }),
      ),
    ).toBe(true);
    expect(
      memoryMatchesWork(
        { ...none, paths: ["art/*.png"] },
        work({ paths: ["art/tiles/a.png"] }),
      ),
    ).toBe(false);
    expect(memoryMatchesWork({ ...none, paths: ["art/**"] }, work())).toBe(
      false,
    );
  });

  test("the role must be admitted even when a condition hits", () => {
    const designOnly = { ...signing, roles: ["design_director"] };
    expect(
      memoryMatchesWork(designOnly, work({ capabilities: ["android.sign"] })),
    ).toBe(false);
    expect(
      memoryMatchesWork(
        designOnly,
        work({ role_id: "design_director", capabilities: ["android.sign"] }),
      ),
    ).toBe(true);
  });

  test("no condition: every work item of an admitted role", () => {
    expect(memoryMatchesWork(none, work())).toBe(true);
    expect(memoryMatchesWork({ ...none, roles: ["pm"] }, work())).toBe(false);
  });

  test("only on_match entries are matched", () => {
    const items = [
      item("x/pinned", { applies_to: signing }),
      item("x/match", { load: "on_match", applies_to: signing }),
      item("x/demand", { load: "on_demand", applies_to: signing }),
    ];
    expect(
      matchedMemoryFor(items, work({ capabilities: ["android.sign"] })).map(
        (i) => i.key,
      ),
    ).toEqual(["x/match"]);
  });

  test("work context: capability keys without versions, card template and risk tags, machine tags", () => {
    expect(
      memoryWorkContext(
        "coder",
        { template: "release", risk_tags: ["security"] },
        {
          requirements: {
            capabilities: ["android.sign>=2", "android.sign", "bad key!"],
            tags: ["gpu"],
          },
        },
      ),
    ).toEqual({
      role_id: "coder",
      capabilities: ["android.sign"],
      tags: ["release", "security", "gpu"],
      paths: [],
    });
    expect(memoryWorkContext("pm", undefined, undefined)).toEqual(
      work({ role_id: "pm" }),
    );
  });
});

describe("briefing: told once, changes told as rN → rM", () => {
  const ctx = work({ capabilities: ["android.sign"] });
  const pinned = item("a/pinned");
  const match = item("b/match", {
    load: "on_match",
    applies_to: { ...none, capabilities: ["android.sign"] },
  });

  test("a launched session gets the work item's on_match once, nothing for pinned it already has", () => {
    const { seen } = memoryLaunchBriefing([pinned, match], "coder");
    const first = memoryBriefing([pinned, match], "coder", ctx, seen);
    expect(first.briefing.matched.map((m) => m.key)).toEqual(["b/match"]);
    expect(first.briefing.updated).toEqual([]);
    const second = memoryBriefing([pinned, match], "coder", ctx, first.seen);
    expect(memoryBriefingEmpty(second.briefing)).toBe(true);
  });

  test("a pinned entry changed mid-session gives one change line with the new summary", () => {
    const { seen } = memoryLaunchBriefing([pinned], "coder");
    const changed = { ...pinned, revision: 3, summary: "新口径" };
    const read = memoryBriefing([changed], "coder", undefined, seen);
    expect(read.briefing.updated).toEqual([
      {
        key: "a/pinned",
        revision: 3,
        title: "a/pinned",
        summary: "新口径",
        from_revision: 1,
        line: "记忆已更新：a/pinned r1 → r3",
      },
    ]);
    expect(
      memoryBriefing([changed], "coder", undefined, read.seen).briefing,
    ).toEqual(memoryBriefing([], "coder", undefined, []).briefing);
  });

  test("a pinned entry new to the session is told as new; a retired one as gone", () => {
    const { seen } = memoryLaunchBriefing([pinned], "coder");
    const fresh = item("c/fresh");
    const read = memoryBriefing([fresh], "coder", undefined, seen);
    expect(read.briefing.updated.map((u) => u.line)).toEqual([
      "记忆已新增：c/fresh r1",
    ]);
    expect(read.briefing.removed).toEqual([
      { key: "a/pinned", line: "记忆已作废或不再适用：a/pinned" },
    ]);
  });

  test("another role or an unrelated work item gets nothing", () => {
    const designer = item("d/design", {
      applies_to: { ...none, roles: ["design_director"] },
    });
    const read = memoryBriefing(
      [designer, match],
      "coder",
      work({ capabilities: ["android.emulator"], tags: ["dev"] }),
      [],
    );
    expect(memoryBriefingEmpty(read.briefing)).toBe(true);
    expect(read.seen).toEqual([]);
  });

  test("at most eight on_match summaries of at most 300 characters; the rest counted and recorded", () => {
    const many = Array.from({ length: MEMORY_MATCH_MAX_ENTRIES + 2 }, (_, i) =>
      item(`m/${String(i).padStart(2, "0")}`, {
        load: "on_match",
        summary: "长".repeat(400),
        applies_to: { ...none, capabilities: ["android.sign"] },
      }),
    );
    const read = memoryBriefing(many, "coder", ctx, []);
    expect(read.briefing.matched).toHaveLength(MEMORY_MATCH_MAX_ENTRIES);
    expect(read.briefing.omitted).toBe(2);
    expect(
      read.briefing.matched.every(
        (m) =>
          [...m.summary].length === MEMORY_MATCH_SUMMARY_MAX &&
          m.summary.endsWith("…"),
      ),
    ).toBe(true);
    expect(read.seen).toHaveLength(MEMORY_MATCH_MAX_ENTRIES + 2);
  });
});

describe("capability note migration content", () => {
  test("key, kind, load, applies_to and body follow plan §7; the body is the note verbatim", () => {
    const note = "签名走受管签名服务。\n\n  步骤见 docs/release.md";
    const input = capabilityNoteMemoryInput("managed-signing", note);
    expect(input).toMatchObject({
      key: "capability/managed-signing",
      kind: "reference",
      load: "on_match",
      applies_to: { capabilities: ["managed-signing"] },
      body: note,
      title: "managed-signing",
      summary: "签名走受管签名服务。 步骤见 docs/release.md",
    });
    expect(capabilityMemoryKey("x")).toBe(`${CAPABILITY_MEMORY_PREFIX}x`);
    expect(capabilityTopicOfMemoryKey("capability/release-builds")).toBe(
      "release-builds",
    );
    expect(capabilityTopicOfMemoryKey("capability/a/b")).toBeUndefined();
    expect(capabilityTopicOfMemoryKey("art/palette")).toBeUndefined();
    expect(condenseMemoryText("a".repeat(10), 5)).toBe("aaaa…");
  });
});

describe("selection shared by injection and the memory page preview (C-885)", () => {
  test("pinned: the role's entries by key with their core.md line, chars and budget", () => {
    const items = [
      item("b/rule", { summary: "主色 #6B8E5A，\n按色值验收", revision: 3 }),
      item("a/other", { applies_to: { ...none, roles: ["pm"] } }),
      item("c/match", { load: "on_match" }),
    ];
    const selection = selectPinnedMemory(items, "coder");
    expect(selection).toEqual({
      selected: [
        {
          key: "b/rule",
          revision: 3,
          title: "b/rule",
          summary: "主色 #6B8E5A，\n按色值验收",
          line: '- b/rule r3："主色 #6B8E5A， 按色值验收"',
        },
      ],
      omitted: 0,
      chars: [...'- b/rule r3："主色 #6B8E5A， 按色值验收"'].length,
      budget: {
        entries: MEMORY_PINNED_MAX_ENTRIES,
        chars: MEMORY_PINNED_MAX_CHARS,
      },
    });
  });

  test("pinned over ten entries: the first ten by key, the rest counted", () => {
    const items = Array.from({ length: 13 }, (_, i) =>
      item(`k/${String(12 - i).padStart(2, "0")}`, { summary: "短" }),
    );
    const selection = selectPinnedMemory(items, "coder");
    expect(selection.selected.map((s) => s.key)).toEqual(
      Array.from({ length: 10 }, (_, i) => `k/${String(i).padStart(2, "0")}`),
    );
    expect(selection.omitted).toBe(3);
  });

  test("pinned over 1500 characters: cut before the line that would exceed it", () => {
    const items = Array.from({ length: 8 }, (_, i) =>
      item(`k/${i}`, { summary: "长".repeat(300) }),
    );
    const selection = selectPinnedMemory(items, "coder");
    expect(selection.selected).toHaveLength(4);
    expect(selection.omitted).toBe(4);
    expect(selection.chars).toBeLessThanOrEqual(MEMORY_PINNED_MAX_CHARS);
    expect(
      selection.chars + [...(selection.selected[0]?.line ?? "")].length,
    ).toBeGreaterThan(MEMORY_PINNED_MAX_CHARS);
    expect(
      selectPinnedMemory(items, "coder", { entries: 2, chars: 99999 }).selected,
    ).toHaveLength(2);
  });

  test("on_match: hitting entries by key, at most eight, summaries cut to 300", () => {
    const hit = { ...none, tags: ["ui"] };
    const items = [
      ...Array.from({ length: 10 }, (_, i) =>
        item(`m/${i}`, {
          load: "on_match",
          applies_to: hit,
          summary: "长".repeat(400),
        }),
      ),
      item("x/miss", {
        load: "on_match",
        applies_to: { ...none, tags: ["release"] },
      }),
      item("x/pinned", { applies_to: hit }),
    ];
    const selection = selectMatchedMemory(items, work({ tags: ["ui"] }));
    expect(selection.selected.map((s) => s.key)).toEqual(
      Array.from({ length: 8 }, (_, i) => `m/${i}`),
    );
    expect(selection.omitted).toBe(2);
    expect(selection.budget).toEqual({
      entries: MEMORY_MATCH_MAX_ENTRIES,
      summary_chars: MEMORY_MATCH_SUMMARY_MAX,
    });
    expect(selection.selected.every((s) => [...s.summary].length === 300)).toBe(
      true,
    );
    expect(
      selectMatchedMemory(
        items,
        work({ role_id: "pm", tags: ["release"] }),
      ).selected.map((s) => s.key),
    ).toEqual(["x/miss"]);
  });
});
