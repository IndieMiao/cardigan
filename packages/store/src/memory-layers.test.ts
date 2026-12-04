import type { MemoryPrincipal } from "@cardigan/domain";
import { describe, expect, test } from "vitest";
import {
  editMemoryEntry,
  getMemory,
  getMemoryAsset,
  listMemory,
  listMemoryEvents,
  MEMORY_SHARED_SPACE,
  memoryToolHost,
  memoryVersion,
  retireMemoryEntry,
  searchMemory,
  writeEmployeeNoteEntry,
} from "./memory.js";
import {
  launchProjectMemory,
  layeredMemory,
  projectMemoryConflicts,
  readMemoryBriefing,
} from "./memory-briefing.js";
import { withTempStore } from "./test-support.js";

/**
 * C-883: the role, global and employee layers in SQLite. Role and global
 * rows are shared by every project; employee notes are per project and
 * follow the employee across sessions and Assignments.
 */

const now = "2026-12-04T00:00:00.000Z";
const later = "2026-12-04T01:00:00.000Z";
const owner: MemoryPrincipal = { kind: "owner" };
const zhao = (assignment_id: string): MemoryPrincipal => ({
  kind: "agent",
  assignment_id,
  role_id: "coder",
  employee_id: "E-1",
});
const pm: MemoryPrincipal = {
  kind: "pm_office",
  assignment_id: "A-90",
  role_id: "pm",
  employee_id: "E-5",
};
const role = { scope: "role", scope_ref: "coder" } as const;
const global = { scope: "global", scope_ref: "" } as const;

const rule = (key: string, summary: string, extra = {}) => ({
  key,
  kind: "rule",
  title: key,
  summary,
  body: "",
  load: "pinned",
  ...extra,
});
const note = (key: string, summary: string) => ({
  key,
  title: key,
  summary,
  body: "",
  load: "pinned",
});

function projects(store: Parameters<typeof listMemory>[0]) {
  store.createProject({ id: "sensen" });
  store.createProject({ id: "cardigan" });
}

describe("employee notes follow the employee", () => {
  test("written by one Assignment, loaded by the next session and another Assignment of the employee", () =>
    withTempStore((store) => {
      projects(store);
      const written = writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("my/build", "先 pnpm install 再 tsc -b"),
        now,
      );
      expect(written).toMatchObject({
        entry: { scope: "employee", scope_ref: "E-1", kind: "reference" },
        revision: { status: "confirmed", author: { employee_id: "E-1" } },
      });
      const line = '- my/build r1（员工笔记）："先 pnpm install 再 tsc -b"';
      // A new session of the same Assignment.
      expect(
        launchProjectMemory(
          store,
          "sensen",
          "A-1",
          "coder",
          later,
          "E-1",
        )?.pinned.selected.map((s) => s.line),
      ).toEqual([line]);
      // Another Assignment of the same employee, another role even.
      expect(
        launchProjectMemory(
          store,
          "sensen",
          "A-2",
          "reviewer",
          later,
          "E-1",
        )?.pinned.selected.map((s) => s.line),
      ).toEqual([line]);
      // Another employee, or another project, does not see it.
      expect(
        launchProjectMemory(store, "sensen", "A-3", "coder", later, "E-2"),
      ).toBeUndefined();
      expect(
        launchProjectMemory(store, "cardigan", "A-4", "coder", later, "E-1"),
      ).toBeUndefined();
    }));

  test("a running session hears about a note its employee wrote elsewhere", () =>
    withTempStore((store) => {
      projects(store);
      launchProjectMemory(store, "sensen", "A-2", "coder", now, "E-1");
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("my/build", "先 tsc -b"),
        now,
      );
      const briefing = readMemoryBriefing(store, "sensen", {
        assignment_id: "A-2",
        role_id: "coder",
        employee_id: "E-1",
        now: later,
      });
      expect(briefing.updated).toMatchObject([
        {
          key: "my/build",
          layer: "employee",
          line: "记忆已新增：my/build r1（员工笔记）",
        },
      ]);
    }));

  test("quota: at most 20 active notes; taking one down frees room", () =>
    withTempStore((store) => {
      projects(store);
      for (let i = 0; i < 20; i++)
        writeEmployeeNoteEntry(
          store,
          "sensen",
          zhao("A-1"),
          note(`n/${i}`, "短"),
          now,
        );
      expect(() =>
        writeEmployeeNoteEntry(
          store,
          "sensen",
          zhao("A-1"),
          note("n/20", "短"),
          now,
        ),
      ).toThrow(/最多 20 条/);
      // Rewriting an existing note is fine.
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("n/0", "改"),
        now,
      );
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        { key: "n/1", change: "retire" },
        now,
      );
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("n/20", "短"),
        now,
      );
      // Another employee has their own quota.
      writeEmployeeNoteEntry(
        store,
        "sensen",
        { ...zhao("A-9"), employee_id: "E-2" },
        note("n/0", "短"),
        now,
      );
    }));

  test("PM Office takes a note down through the tool host; the employee cannot touch another's note", () =>
    withTempStore((store) => {
      projects(store);
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("my/build", "x"),
        now,
      );
      const host = memoryToolHost(store);
      const idem = (key: string) => ({ scope: "t", key, request: key });
      expect(() =>
        host.revokeNote(
          "sensen",
          { ...zhao("A-7"), employee_id: "E-2" },
          { employee_id: "E-1", key: "my/build", reason: "x" },
          now,
          { idempotency: idem("a") },
        ),
      ).toThrow();
      host.revokeNote(
        "sensen",
        pm,
        { employee_id: "E-1", key: "my/build", reason: "与出包规则冲突" },
        now,
        { idempotency: idem("b") },
      );
      expect(
        getMemory(store, "sensen", "my/build", {
          scope: "employee",
          scope_ref: "E-1",
        })?.entry,
      ).toMatchObject({ status: "retired", retired_reason: "与出包规则冲突" });
      // The owner restores it on the memory page.
      retireMemoryEntry(
        store,
        "sensen",
        owner,
        "my/build",
        false,
        undefined,
        later,
        {
          space: { scope: "employee", scope_ref: "E-1" },
        },
      );
    }));

  test("without an employee there are no notes", () =>
    withTempStore((store) => {
      projects(store);
      expect(() =>
        writeEmployeeNoteEntry(
          store,
          "sensen",
          { kind: "agent", assignment_id: "A-1", role_id: "coder" },
          note("x", "y"),
          now,
        ),
      ).toThrow(/没有员工身份/);
    }));
});

describe("role and global layers are shared across projects", () => {
  test("written once by the owner, loaded in every project, with ids of their own", () =>
    withTempStore((store) => {
      projects(store);
      editMemoryEntry(store, "sensen", owner, rule("p/one", "项目"), now);
      const r = editMemoryEntry(
        store,
        "sensen",
        owner,
        rule("review/lint", "先跑 lint"),
        now,
        { space: role },
      );
      const g = editMemoryEntry(
        store,
        "cardigan",
        owner,
        rule("naming", "提交信息用英文"),
        now,
        { space: global },
      );
      expect(r.entry).toMatchObject({
        id: "MEMS-1",
        project_id: MEMORY_SHARED_SPACE,
        scope: "role",
        scope_ref: "coder",
      });
      expect(g.entry.id).toBe("MEMS-2");
      for (const project of ["sensen", "cardigan"])
        expect(
          layeredMemory(store, project, "coder").items.map(
            (i) => `${i.layer}:${i.key}`,
          ),
        ).toEqual([
          ...(project === "sensen" ? ["project:p/one"] : []),
          "role:review/lint",
          "global:naming",
        ]);
      // Other roles do not load the coder's layer.
      expect(
        layeredMemory(store, "sensen", "reviewer").items.map((i) => i.key),
      ).toEqual(["p/one", "naming"]);
      // Lists and details per layer; the project layer is unchanged.
      expect(listMemory(store, "sensen").map((i) => i.entry.key)).toEqual([
        "p/one",
      ]);
      expect(
        listMemory(store, "cardigan", {}, role).map((i) => i.entry.key),
      ).toEqual(["review/lint"]);
      expect(
        listMemory(store, "cardigan", {}, { scope: "role", scope_ref: null }),
      ).toHaveLength(1);
      expect(getMemory(store, "sensen", "naming")).toBeUndefined();
      expect(getMemory(store, "sensen", "naming", global)?.entry.id).toBe(
        "MEMS-2",
      );
      // Events of the shared layers reach every project's page.
      expect(memoryVersion(store, "sensen")).toBe(
        memoryVersion(store, "cardigan"),
      );
      expect(
        listMemoryEvents(store, "cardigan").map((e) => e.entry_id),
      ).toEqual(["MEMS-1", "MEMS-2"]);
      // Search reaches the layers asked for.
      expect(
        searchMemory(store, "sensen", "英文", 10, [
          { scope: "project", scope_ref: "sensen" },
          role,
          global,
        ]).map((h) => h.entry.key),
      ).toEqual(["naming"]);
      expect(searchMemory(store, "sensen", "英文")).toEqual([]);
    }));

  test("Agents and PM Office do not write the shared layers", () =>
    withTempStore((store) => {
      projects(store);
      expect(() =>
        editMemoryEntry(store, "sensen", pm, rule("x", "y"), now, {
          space: global,
        }),
      ).toThrow(/只有所有者/);
      expect(() =>
        editMemoryEntry(
          store,
          "sensen",
          { kind: "system" },
          rule("x", "y"),
          now,
          {
            space: role,
          },
        ),
      ).toThrow(/只有所有者/);
    }));

  test("assets of the shared layers are readable from any project", () =>
    withTempStore((store) => {
      projects(store);
      editMemoryEntry(store, "sensen", owner, rule("g", "y"), now, {
        space: global,
      });
      store.database
        .prepare(
          "INSERT INTO memory_assets (seq, id, project_id, entry_id, sha256, size, mime, filename, created_at, created_by) VALUES (7, 'MA-7', '*', 'MEMS-1', 'x', 1, 'image/png', 'a.png', ?, '{\"kind\":\"human\"}')",
        )
        .run(now);
      expect(getMemoryAsset(store, "cardigan", "MA-7")?.entry_id).toBe(
        "MEMS-1",
      );
    }));
});

describe("merge and conflicts", () => {
  test("project > role > global for a key; an employee note never replaces a confirmed entry", () =>
    withTempStore((store) => {
      projects(store);
      editMemoryEntry(
        store,
        "sensen",
        owner,
        rule("release/version", "项目口径"),
        now,
      );
      editMemoryEntry(
        store,
        "sensen",
        owner,
        rule("release/version", "角色口径"),
        now,
        { space: role },
      );
      editMemoryEntry(
        store,
        "sensen",
        owner,
        rule("release/version", "全局口径"),
        now,
        { space: global },
      );
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("release/version", "我的口径"),
        now,
      );
      const merged = layeredMemory(store, "sensen", "coder", "E-1");
      expect(merged.items.map((i) => `${i.layer}:${i.summary}`)).toEqual([
        "project:项目口径",
      ]);
      expect(merged.overridden.map((o) => o.layer)).toEqual(["role", "global"]);
      expect(merged.conflicts.map((c) => c.line)).toEqual([
        "层级冲突：E-1 的员工笔记 release/version 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
      ]);
      // Launch injects only the project's line.
      expect(
        launchProjectMemory(
          store,
          "sensen",
          "A-1",
          "coder",
          now,
          "E-1",
        )?.pinned.selected.map((s) => s.line),
      ).toEqual(['- release/version r1："项目口径"']);
    }));

  test("PM Office hears about each conflict once in get_updates; others never do", () =>
    withTempStore((store) => {
      projects(store);
      editMemoryEntry(store, "sensen", owner, rule("ship", "规则"), now);
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        note("ship", "我的"),
        now,
      );
      expect(projectMemoryConflicts(store, "sensen")).toHaveLength(1);
      const read = (assignment_id: string, conflicts: boolean) =>
        readMemoryBriefing(store, "sensen", {
          assignment_id,
          role_id: conflicts ? "pm" : "coder",
          now: later,
          conflicts,
        });
      expect(read("A-90", true).conflicts).toEqual([
        {
          key: "ship",
          line: "层级冲突：E-1 的员工笔记 ship 与项目层已确认的规则同键，笔记不加载，请核对后撤下或改键",
        },
      ]);
      expect(read("A-90", true).conflicts).toBeUndefined();
      expect(read("A-2", false).conflicts).toBeUndefined();
      // Solved (the note is taken down), then back: told again.
      writeEmployeeNoteEntry(
        store,
        "sensen",
        zhao("A-1"),
        { key: "ship", change: "retire" },
        now,
      );
      expect(read("A-90", true).conflicts).toBeUndefined();
      retireMemoryEntry(
        store,
        "sensen",
        owner,
        "ship",
        false,
        undefined,
        later,
        {
          space: { scope: "employee", scope_ref: "E-1" },
        },
      );
      expect(read("A-90", true).conflicts).toHaveLength(1);
    }));
});
