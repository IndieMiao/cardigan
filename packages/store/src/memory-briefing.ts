import {
  type CapabilityGuideEntry,
  capabilityMemoryKey,
  capabilityNoteMemoryInput,
  capabilityTopicOfMemoryKey,
  freshMemoryConflicts,
  type MemoryBriefing,
  type MemoryChannel,
  type MemoryConflict,
  type MemoryLaunchBriefing,
  type MemoryListItem,
  type MemoryMerge,
  type MemorySeen,
  type MemoryWorkContext,
  memoryBriefing,
  memoryLaunchBriefing,
  memoryProjectConflicts,
  mergeMemoryLists,
} from "@cardigan/domain";
import {
  listCapabilityGuides,
  migratedCapabilityMemory,
} from "./capability-guides.js";
import { countMemoryUse, editMemoryEntry, listMemory } from "./memory.js";
import type { Store } from "./store.js";

/**
 * C-881: project memory reaching Agents (plan §4) and the migration of
 * project-level capability notes into memory (plan §7). The selection rules
 * live in `@cardigan/domain` (memory-load.ts); this file reads the entries,
 * keeps the per-Assignment "seen" rows of `memory_briefings` and writes the
 * migrated entries through the ordinary memory write path.
 */

type Row = Record<string, unknown>;

function seenRows(
  store: Store,
  project: string,
  assignment_id: string,
): MemorySeen[] {
  return (
    store.database
      .prepare(
        "SELECT entry_id, key, revision, channel FROM memory_briefings WHERE project_id = ? AND assignment_id = ? ORDER BY key",
      )
      .all(project, assignment_id) as Row[]
  ).map((row) => ({
    entry_id: String(row.entry_id),
    key: String(row.key),
    revision: Number(row.revision),
    channel: String(row.channel) as MemoryChannel,
  }));
}

function replaceSeen(
  store: Store,
  project: string,
  assignment_id: string,
  seen: readonly MemorySeen[],
  now: string,
) {
  store.database
    .prepare(
      "DELETE FROM memory_briefings WHERE project_id = ? AND assignment_id = ?",
    )
    .run(project, assignment_id);
  const insert = store.database.prepare(
    "INSERT INTO memory_briefings (project_id, assignment_id, entry_id, key, revision, channel, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const s of seen)
    insert.run(
      project,
      assignment_id,
      s.entry_id,
      s.key,
      s.revision,
      s.channel,
      now,
    );
}

/** What this Assignment's session has been shown (empty before any launch). */
export function memorySeenBy(
  store: Store,
  project: string,
  assignment_id: string,
): MemorySeen[] {
  return store.uow.read(() => seenRows(store, project, assignment_id));
}

/**
 * C-883: what one Assignment loads from the four layers: the project's
 * entries, its role's layer, the global layer and (with an employee) the
 * employee's notes in this project, merged by `mergeMemoryLayers`.
 */
export function layeredMemory(
  store: Store,
  project: string,
  role_id: string,
  employee_id?: string | undefined,
): MemoryMerge {
  return mergeMemoryLists(
    {
      project: listMemory(store, project),
      role: listMemory(
        store,
        project,
        {},
        { scope: "role", scope_ref: role_id },
      ),
      global: listMemory(
        store,
        project,
        {},
        { scope: "global", scope_ref: "" },
      ),
      ...(employee_id
        ? {
            employee: listMemory(
              store,
              project,
              {},
              { scope: "employee", scope_ref: employee_id },
            ),
          }
        : {}),
    },
    employee_id,
  );
}

function groupByRef(items: readonly MemoryListItem[]) {
  const out = new Map<string, MemoryListItem[]>();
  for (const item of items) {
    const list = out.get(item.entry.scope_ref) ?? [];
    list.push(item);
    out.set(item.entry.scope_ref, list);
  }
  return out;
}

/**
 * C-883: every layer conflict of the project (for PM Office and the memory
 * page): each role layer against the project and global layers, and each
 * employee's notes against the layers of the employee's role.
 */
export function projectMemoryConflicts(
  store: Store,
  project: string,
): MemoryConflict[] {
  const roles = groupByRef(
    listMemory(store, project, {}, { scope: "role", scope_ref: null }),
  );
  const notes = groupByRef(
    listMemory(store, project, {}, { scope: "employee", scope_ref: null }),
  );
  const employees = store.uow.read((tx) =>
    [...notes].map(([employee_id, items]) => ({
      employee_id,
      role_id: tx.employees.get(employee_id as never)?.role_id ?? "",
      notes: items,
    })),
  );
  return memoryProjectConflicts({
    project: listMemory(store, project),
    global: listMemory(store, project, {}, { scope: "global", scope_ref: "" }),
    roles,
    employees,
  });
}

/**
 * The launch's memory: pinned summaries for the role (and, since C-883, from
 * the role, global and employee layers too) and the count of loaded entries.
 * Replaces the Assignment's seen rows, since a new session starts from what
 * this launch injects. Undefined when nothing loads, so the Core Prompt
 * stays as before.
 */
export function launchProjectMemory(
  store: Store,
  project: string,
  assignment_id: string,
  role_id: string,
  now: string,
  employee_id?: string | undefined,
): MemoryLaunchBriefing | undefined {
  const { items } = layeredMemory(store, project, role_id, employee_id);
  const { launch, seen } = memoryLaunchBriefing(items, role_id);
  store.uow.run(() => {
    replaceSeen(store, project, assignment_id, seen, now);
    // C-882: the summaries this launch injects count as used.
    countMemoryUse(
      store,
      project,
      entryIds(items, launch.pinned.selected),
      "inject",
      now,
    );
  });
  return launch.total === 0 ? undefined : launch;
}

/** Entry ids of the shown lines, looked up by key. */
function entryIds(
  items: readonly { readonly key: string; readonly entry_id: string }[],
  shown: readonly { readonly key: string }[],
): string[] {
  const byKey = new Map(items.map((item) => [item.key, item.entry_id]));
  return shown.flatMap((line) => {
    const id = byKey.get(line.key);
    return id === undefined ? [] : [id];
  });
}

/**
 * What one `get_updates` tells the caller about memory: on_match entries its
 * work item hits that it has not seen, and changes to entries it has seen.
 * Records the new view, so each notice is given once per session.
 */
export function readMemoryBriefing(
  store: Store,
  project: string,
  input: {
    readonly assignment_id: string;
    readonly role_id: string;
    readonly work?: MemoryWorkContext | undefined;
    readonly now: string;
    /** C-883: the Assignment's employee, whose notes load too. */
    readonly employee_id?: string | undefined;
    /** C-883: PM Office is told about layer conflicts, once each. */
    readonly conflicts?: boolean | undefined;
  },
): MemoryBriefing {
  const { items } = layeredMemory(
    store,
    project,
    input.role_id,
    input.employee_id,
  );
  // Read first: most reads change nothing and need no write lock.
  const before = memorySeenBy(store, project, input.assignment_id);
  const { briefing, seen } = memoryBriefing(
    items,
    input.role_id,
    input.work,
    before,
  );
  const same =
    before.length === seen.length &&
    seen.every((s) =>
      before.some(
        (b) =>
          b.entry_id === s.entry_id &&
          b.revision === s.revision &&
          b.channel === s.channel,
      ),
    );
  // C-882: summaries pushed by this read count as used.
  const shown = entryIds(items, [...briefing.matched, ...briefing.updated]);
  if (!same || shown.length > 0)
    store.uow.run(() => {
      if (!same)
        replaceSeen(store, project, input.assignment_id, seen, input.now);
      countMemoryUse(store, project, shown, "inject", input.now);
    });
  if (!input.conflicts) return briefing;
  const told = conflictNotices(store, project, input.assignment_id);
  const { fresh, seen: lines } = freshMemoryConflicts(
    projectMemoryConflicts(store, project),
    told,
  );
  if (lines.length !== told.length || fresh.length > 0)
    store.uow.run(() =>
      replaceConflictNotices(
        store,
        project,
        input.assignment_id,
        lines,
        input.now,
      ),
    );
  return fresh.length === 0
    ? briefing
    : {
        ...briefing,
        conflicts: fresh.map((c) => ({ key: c.key, line: c.line })),
      };
}

function conflictNotices(
  store: Store,
  project: string,
  assignment_id: string,
): string[] {
  return store.uow.read(() =>
    (
      store.database
        .prepare(
          "SELECT line FROM memory_conflict_notices WHERE project_id = ? AND assignment_id = ? ORDER BY line",
        )
        .all(project, assignment_id) as Row[]
    ).map((row) => String(row.line)),
  );
}

function replaceConflictNotices(
  store: Store,
  project: string,
  assignment_id: string,
  lines: readonly string[],
  now: string,
) {
  store.database
    .prepare(
      "DELETE FROM memory_conflict_notices WHERE project_id = ? AND assignment_id = ?",
    )
    .run(project, assignment_id);
  const insert = store.database.prepare(
    "INSERT OR IGNORE INTO memory_conflict_notices (project_id, assignment_id, line, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (const line of lines) insert.run(project, assignment_id, line, now);
}

// ------------------------------------------------ capability guide migration

export interface CapabilityMigrationReport {
  /** Topics written to memory by this run. */
  readonly migrated: readonly string[];
  /** Topics already in memory (by this migration or by hand): untouched. */
  readonly existing: readonly string[];
  /**
   * Of `existing`, topics whose memory text Agents now read differs from the
   * old note (edited in memory, retired, or the key was taken by hand).
   */
  readonly differs: readonly string[];
  /** Topics that could not be written, with the reason; they read the old row. */
  readonly failed: readonly {
    readonly topic: string;
    readonly reason: string;
  }[];
}

const MIGRATION_SCOPE = "system:capability-memory-migration";

/**
 * Move a project's project-level capability notes into memory (plan §7):
 * one `capability/<topic>` reference entry each, on_match for work items
 * requiring that capability, the note as body. Safe to run again: a topic
 * whose memory entry is in effect (active, or retired since) is left alone.
 * A key held only by a proposal still waiting for review is written by the
 * host directly, which leaves that proposal stale as any other edit would.
 * The old rows stay as they are and become read-only (see
 * `setCapabilityGuide`).
 */
export function migrateProjectCapabilityGuides(
  store: Store,
  project: string,
  now: string,
): CapabilityMigrationReport {
  const migrated: string[] = [];
  const existing: string[] = [];
  const differs: string[] = [];
  const failed: { topic: string; reason: string }[] = [];
  const notes = listCapabilityGuides(store, project).filter(
    (entry) => entry.scope === "project",
  );
  for (const note of notes) {
    const key = capabilityMemoryKey(note.key);
    const done = migratedCapabilityMemory(store, project, note.key);
    if (done) {
      existing.push(note.key);
      if (
        !(
          done.entry.status === "active" &&
          done.current?.body === note.usage_note
        )
      )
        differs.push(note.key);
      continue;
    }
    const input = capabilityNoteMemoryInput(note.key, note.usage_note);
    try {
      editMemoryEntry(store, project, { kind: "system" }, input, now, {
        idempotency: { scope: MIGRATION_SCOPE, key, request: input },
      });
      migrated.push(note.key);
    } catch (error) {
      failed.push({
        topic: note.key,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { migrated, existing, differs, failed };
}

/**
 * The project-level note of a topic as Agents read it: the confirmed body of
 * its memory entry once migrated (null when that entry is retired), otherwise
 * the old row. A pending entry (an unreviewed new-key proposal) is not in
 * effect, so the old row is read.
 */
export function projectCapabilityNote(
  store: Store,
  project: string,
  topic: string,
  legacy: readonly CapabilityGuideEntry[] = listCapabilityGuides(
    store,
    project,
  ),
): string | null {
  const detail = migratedCapabilityMemory(store, project, topic);
  if (detail)
    return detail.entry.status === "active" && detail.current
      ? detail.current.body
      : null;
  return (
    legacy.find((entry) => entry.scope === "project" && entry.key === topic)
      ?.usage_note ?? null
  );
}

/** Topics with a project-level note: active migrated entries plus unmigrated rows. */
export function projectCapabilityTopics(
  store: Store,
  project: string,
  legacy: readonly CapabilityGuideEntry[] = listCapabilityGuides(
    store,
    project,
  ),
): string[] {
  const migrated = listMemory(store, project, {
    statuses: ["active", "retired"],
    key_prefix: "capability/",
  });
  const inMemory = new Set<string>();
  const topics = new Set<string>();
  for (const item of migrated) {
    const topic = capabilityTopicOfMemoryKey(item.entry.key);
    if (topic === undefined) continue;
    inMemory.add(topic);
    if (item.entry.status === "active" && item.current) topics.add(topic);
  }
  for (const entry of legacy)
    if (entry.scope === "project" && !inMemory.has(entry.key))
      topics.add(entry.key);
  return [...topics].sort();
}
