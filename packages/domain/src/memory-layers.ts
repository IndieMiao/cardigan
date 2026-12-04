import type { MemoryKind, MemoryListItem, MemoryScope } from "./memory.js";
import {
  contradictingClaims,
  memoryRuleClaims,
} from "./memory-contradictions.js";
import { memoryKeyGroup } from "./memory-governance.js";
import {
  byMemoryLayerKey,
  MEMORY_LAYER_ORDER,
  type MemoryLoadItem,
  memoryLoadItems,
} from "./memory-load.js";

/**
 * C-883 (plan §8 M3): four layers of memory and how they merge into what one
 * Assignment loads. Pure rules only (§20.2).
 *
 * - project: the project's own entries (M1).
 * - role: cross-project experience of one role.
 * - global: cross-project rules for every project.
 * - employee: an employee's own notes in a project, reference only.
 *
 * Merging, per key: the most specific confirmed layer wins
 * (project > role > global), except that a confirmed rule is only replaced by
 * a more specific rule; a more specific non-rule entry with the same key is
 * set aside and reported. Employee notes never replace a confirmed entry: a
 * note whose key some confirmed entry uses is not loaded and is reported.
 * Reports go to PM Office (`get_updates`) and the memory page.
 */

export const MEMORY_LAYER_LABELS: Readonly<Record<MemoryScope, string>> = {
  project: "项目层",
  role: "角色层",
  global: "全局层",
  employee: "员工笔记",
};

const KIND_LABELS: Readonly<Record<MemoryKind, string>> = {
  rule: "规则",
  reference: "参考",
  fact: "台账",
};

/** The confirmed layers, most specific first; employee notes come after. */
export const MEMORY_RULE_PRECEDENCE: readonly MemoryScope[] = [
  "project",
  "role",
  "global",
];

/** Loadable entries of each layer (`memoryLoadItems` of each list). */
export interface MemoryLayerItems {
  readonly project?: readonly MemoryLoadItem[];
  /** Role layer entries of the one role being loaded. */
  readonly role?: readonly MemoryLoadItem[];
  readonly global?: readonly MemoryLoadItem[];
  /** Notes of the one employee being loaded. */
  readonly employee?: readonly MemoryLoadItem[];
}

/** An entry a more specific layer replaced. */
export interface MemoryOverride {
  readonly key: string;
  readonly layer: MemoryScope;
  readonly revision: number;
  readonly by_layer: MemoryScope;
}

export type MemoryConflictKind =
  /** An employee note uses the key of a confirmed entry: the note is not loaded. */
  | "employee_note"
  /** A more specific non-rule entry meets a confirmed rule: the rule is loaded. */
  | "rule_kept"
  /**
   * C-884: two loaded rules of one key group (`art/…`) may contradict each
   * other (`memoryRuleClaims`); both stay loaded, PM Office checks.
   */
  | "rule_contradiction";

/** A conflict between layers, worded for PM Office. */
export interface MemoryConflict {
  readonly kind: MemoryConflictKind;
  readonly key: string;
  /** The layer whose entry is set aside. */
  readonly layer: MemoryScope;
  readonly revision: number;
  /** The layer whose entry is loaded instead. */
  readonly against_layer: MemoryScope;
  readonly against_kind: MemoryKind;
  /** The note's employee, for `employee_note`. */
  readonly employee_id?: string;
  /** C-884: the other rule, for `rule_contradiction`. */
  readonly against_key?: string;
  readonly against_revision?: number;
  readonly line: string;
}

export interface MemoryMerge {
  /** What loads, layer by layer (project first), by key within a layer. */
  readonly items: readonly MemoryLoadItem[];
  readonly overridden: readonly MemoryOverride[];
  readonly conflicts: readonly MemoryConflict[];
}

function conflictLine(
  kind: MemoryConflictKind,
  key: string,
  layer: MemoryScope,
  against: MemoryLoadItem & { layer: MemoryScope },
  employee_id: string | undefined,
): string {
  const loaded = `${MEMORY_LAYER_LABELS[against.layer]}已确认的${KIND_LABELS[against.kind]}`;
  return kind === "employee_note"
    ? `层级冲突：${employee_id ? `${employee_id} 的` : ""}员工笔记 ${key} 与${loaded}同键，笔记不加载，请核对后撤下或改键`
    : `层级冲突：${MEMORY_LAYER_LABELS[layer]} ${key} 不是规则，不能覆盖${loaded}，按规则加载，请核对`;
}

/**
 * Merge the layers of one role (and, optionally, one employee) into what
 * loads. `employee_id` only words the conflict lines.
 */
export function mergeMemoryLayers(
  layers: MemoryLayerItems,
  employee_id?: string,
): MemoryMerge {
  const tagged = (layer: MemoryScope) =>
    (layers[layer as keyof MemoryLayerItems] ?? []).map((item) => ({
      ...item,
      layer,
    }));
  const byKey = new Map<string, (MemoryLoadItem & { layer: MemoryScope })[]>();
  for (const layer of MEMORY_RULE_PRECEDENCE)
    for (const item of tagged(layer)) {
      const list = byKey.get(item.key) ?? [];
      list.push(item);
      byKey.set(item.key, list);
    }
  const items: MemoryLoadItem[] = [];
  const overridden: MemoryOverride[] = [];
  const conflicts: MemoryConflict[] = [];
  for (const [key, candidates] of byKey) {
    // Candidates are most specific first. A rule anywhere wins over every
    // more specific non-rule; otherwise the most specific entry wins.
    const winner =
      candidates.find((c) => c.kind === "rule") ??
      (candidates[0] as MemoryLoadItem & { layer: MemoryScope });
    items.push(winner);
    const at = candidates.indexOf(winner);
    candidates.forEach((c, i) => {
      if (c === winner) return;
      if (i < at)
        conflicts.push({
          kind: "rule_kept",
          key,
          layer: c.layer,
          revision: c.revision,
          against_layer: winner.layer,
          against_kind: winner.kind,
          line: conflictLine("rule_kept", key, c.layer, winner, undefined),
        });
      else
        overridden.push({
          key,
          layer: c.layer,
          revision: c.revision,
          by_layer: winner.layer,
        });
    });
  }
  conflicts.push(...memoryRuleContradictions(items));
  for (const note of tagged("employee")) {
    const confirmed = byKey.get(note.key);
    const against = confirmed?.find((c) => items.includes(c));
    if (against) {
      conflicts.push({
        kind: "employee_note",
        key: note.key,
        layer: "employee",
        revision: note.revision,
        against_layer: against.layer,
        against_kind: against.kind,
        ...(employee_id ? { employee_id } : {}),
        line: conflictLine(
          "employee_note",
          note.key,
          "employee",
          against,
          employee_id,
        ),
      });
      continue;
    }
    items.push(note);
  }
  return {
    items: items.sort(byMemoryLayerKey),
    overridden: overridden.sort(byMemoryLayerKey),
    conflicts: conflicts.sort(byMemoryLayerKey),
  };
}

/** Listed entries of each layer, as the store or the memory page reads them. */
export interface MemoryLayerLists {
  readonly project?: readonly MemoryListItem[];
  readonly role?: readonly MemoryListItem[];
  readonly global?: readonly MemoryListItem[];
  readonly employee?: readonly MemoryListItem[];
}

/**
 * `memoryLoadItems` of each layer, then `mergeMemoryLayers`. Shared by the
 * launch, `get_updates` and the memory page's role preview.
 */
export function mergeMemoryLists(
  lists: MemoryLayerLists,
  employee_id?: string,
): MemoryMerge {
  const items: Record<string, MemoryLoadItem[]> = {};
  for (const layer of MEMORY_LAYER_ORDER) {
    const list = lists[layer as keyof MemoryLayerLists];
    if (list) items[layer] = memoryLoadItems(list);
  }
  return mergeMemoryLayers(items, employee_id);
}

/**
 * Every conflict of a project, for PM Office: the project and global layers
 * against each role's layer, and each employee's notes against the layers
 * of that employee's role. Duplicates (same line) are listed once.
 */
export function memoryProjectConflicts(input: {
  readonly project: readonly MemoryListItem[];
  readonly global: readonly MemoryListItem[];
  /** Role layer entries by role id. */
  readonly roles: ReadonlyMap<string, readonly MemoryListItem[]>;
  readonly employees: readonly {
    readonly employee_id: string;
    readonly role_id: string;
    readonly notes: readonly MemoryListItem[];
  }[];
}): MemoryConflict[] {
  const out = new Map<string, MemoryConflict>();
  const add = (merge: MemoryMerge) => {
    for (const c of merge.conflicts) if (!out.has(c.line)) out.set(c.line, c);
  };
  add(mergeMemoryLists({ project: input.project, global: input.global }));
  for (const role of input.roles.values())
    add(
      mergeMemoryLists({
        project: input.project,
        role,
        global: input.global,
      }),
    );
  for (const e of input.employees)
    add(
      mergeMemoryLists(
        {
          project: input.project,
          role: input.roles.get(e.role_id) ?? [],
          global: input.global,
          employee: e.notes,
        },
        e.employee_id,
      ),
    );
  return [...out.values()];
}

/**
 * Conflicts the session has not been told about (by line), and the lines to
 * remember afterwards: all current ones, so a solved conflict that comes
 * back is told again.
 */
export function freshMemoryConflicts(
  conflicts: readonly MemoryConflict[],
  seen: readonly string[],
): { readonly fresh: MemoryConflict[]; readonly seen: string[] } {
  const known = new Set(seen);
  return {
    fresh: conflicts.filter((c) => !known.has(c.line)),
    seen: conflicts.map((c) => c.line),
  };
}

type LayeredItem = MemoryLoadItem & {
  readonly layer?: MemoryScope | undefined;
};

const named = (item: LayeredItem) =>
  `${item.key} r${item.revision}${(item.layer ?? "project") === "project" ? "" : `（${MEMORY_LAYER_LABELS[item.layer ?? "project"]}）`}`;

/** Roles both entries apply to; an empty list applies to every role. */
const sameAudience = (a: LayeredItem, b: LayeredItem) =>
  a.applies_to.roles.length === 0 ||
  b.applies_to.roles.length === 0 ||
  a.applies_to.roles.some((r) => b.applies_to.roles.includes(r));

/**
 * C-884 (plan §8 M4): pairs of loaded rules in one key group (`release/…`,
 * any confirmed layer) whose summaries may contradict each other, by
 * `memoryRuleClaims`. Rules for disjoint roles never meet and are not
 * compared; employee notes are reference only and are left out. Both rules
 * stay loaded: the line asks PM Office to check.
 */
export function memoryRuleContradictions(
  items: readonly LayeredItem[],
): MemoryConflict[] {
  const rules = items
    .filter((i) => i.kind === "rule" && i.layer !== "employee")
    .filter((i) => memoryKeyGroup(i.key) !== null)
    .sort(byMemoryLayerKey);
  const claims = new Map(rules.map((r) => [r, memoryRuleClaims(r.summary)]));
  const out: MemoryConflict[] = [];
  rules.forEach((a, i) => {
    for (const b of rules.slice(i + 1)) {
      if (memoryKeyGroup(a.key) !== memoryKeyGroup(b.key)) continue;
      if (a.key === b.key || !sameAudience(a, b)) continue;
      const pair = contradictingClaims(
        claims.get(a) ?? [],
        claims.get(b) ?? [],
      );
      if (!pair) continue;
      out.push({
        kind: "rule_contradiction",
        key: a.key,
        layer: a.layer ?? "project",
        revision: a.revision,
        against_layer: b.layer ?? "project",
        against_kind: b.kind,
        against_key: b.key,
        against_revision: b.revision,
        line: `规则可能矛盾：${named(a)} 与 ${named(b)}（“${pair[0].text}” / “${pair[1].text}”），请核对`,
      });
    }
  });
  return out;
}
