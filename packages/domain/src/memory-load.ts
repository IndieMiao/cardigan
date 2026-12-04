import type { Card, WorkItem } from "./entities.js";
import { parseCapabilityRequirement } from "./machine-requirements.js";
import {
  MEMORY_SUMMARY_MAX_LENGTH,
  type MemoryAppliesTo,
  type MemoryKind,
  type MemoryListItem,
  type MemoryLoad,
  type MemoryScope,
  memoryAppliesToRole,
} from "./memory.js";

/**
 * C-881: which project memory reaches an Agent, and when (plan §4). Nothing
 * is loaded in full: a launch gets the pinned summaries that apply to its
 * role, a work item gets the on_match summaries it hits, and the next
 * `get_updates` says which of those changed since the session last saw
 * them. Only active entries and their confirmed current revision count.
 * Pure rules only (§20.2): no IO here.
 */

/** Default launch budget: pinned summaries listed at most. */
export const MEMORY_PINNED_MAX_ENTRIES = 10;
/** Default launch budget: characters (code points) of the listed lines. */
export const MEMORY_PINNED_MAX_CHARS = 1500;
/** Default work item budget: on_match summaries pushed at most. */
export const MEMORY_MATCH_MAX_ENTRIES = 8;
/** Default length of one pushed summary, in characters (code points). */
export const MEMORY_MATCH_SUMMARY_MAX = 300;
/** At most this many change lines in one `get_updates`; the rest are counted. */
export const MEMORY_UPDATE_MAX_ENTRIES = 10;

/** One entry as the loading rules see it: its confirmed current revision. */
export interface MemoryLoadItem {
  readonly entry_id: string;
  readonly key: string;
  readonly kind: MemoryKind;
  readonly revision: number;
  readonly title: string;
  readonly summary: string;
  readonly load: MemoryLoad;
  readonly applies_to: MemoryAppliesTo;
  /**
   * C-883: the layer the entry comes from; absent means the project layer.
   * Set by `mergeMemoryLayers` (memory-layers.ts).
   */
  readonly layer?: MemoryScope;
}

/** What a work item offers for matching (plan §4 “派工作项”). */
export interface MemoryWorkContext {
  readonly role_id: string;
  /** Capability keys the work item requires (versions stripped). */
  readonly capabilities: readonly string[];
  /** Card template, card risk tags and the work item's machine tags. */
  readonly tags: readonly string[];
  /** Repository paths the work item touches; empty while unknown. */
  readonly paths: readonly string[];
}

/** How the session got an entry: launch summary or work item push. */
export type MemoryChannel = "pinned" | "on_match";

/** An entry this Assignment's session has been shown, at a revision. */
export interface MemorySeen {
  readonly entry_id: string;
  readonly key: string;
  readonly revision: number;
  readonly channel: MemoryChannel;
}

const byKey = (a: { key: string }, b: { key: string }) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/**
 * C-883: loading order of the layers, most specific first. Budgets cut from
 * the end, so project memory is kept before role, global and employee notes.
 */
export const MEMORY_LAYER_ORDER: readonly MemoryScope[] = [
  "project",
  "role",
  "global",
  "employee",
];

const layerRank = (item: { layer?: MemoryScope | undefined }) =>
  MEMORY_LAYER_ORDER.indexOf(item.layer ?? "project");

/** Layer (project first), then key: one layer alone sorts by key as before. */
export const byMemoryLayerKey = (
  a: { key: string; layer?: MemoryScope | undefined },
  b: { key: string; layer?: MemoryScope | undefined },
) => layerRank(a) - layerRank(b) || byKey(a, b);

/** Active entries with a confirmed current revision, ordered by key. */
export function memoryLoadItems(
  items: readonly MemoryListItem[],
): MemoryLoadItem[] {
  return items
    .flatMap((item) =>
      item.entry.status === "active" &&
      item.current !== null &&
      item.current.status === "confirmed" &&
      item.current.id === item.entry.current_revision_id
        ? [
            {
              entry_id: item.entry.id,
              key: item.entry.key,
              kind: item.entry.kind,
              revision: item.current.number,
              title: item.current.title,
              summary: item.current.summary,
              load: item.current.load,
              applies_to: item.current.applies_to,
            },
          ]
        : [],
    )
    .sort(byKey);
}

/** Pinned entries for one role (empty `roles` = every role), by key. */
export function pinnedMemoryFor(
  items: readonly MemoryLoadItem[],
  role_id: string,
): MemoryLoadItem[] {
  return items
    .filter(
      (item) =>
        item.load === "pinned" && memoryAppliesToRole(item.applies_to, role_id),
    )
    .sort(byMemoryLayerKey);
}

/** `art/**` style globs: `*` stays within a segment, `**` spans segments. */
function globMatches(glob: string, path: string): boolean {
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        pattern += ".*";
        i++;
      } else pattern += "[^/]*";
    } else if (ch === "?") pattern += "[^/]";
    else pattern += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "u").test(path);
}

const intersects = (a: readonly string[], b: readonly string[]) =>
  a.some((value) => b.includes(value));

/**
 * Does an on_match entry hit this work item? The role must be admitted
 * (empty `roles` = every role). When the entry names capabilities, tags or
 * paths, at least one of them must meet the work item's; an entry naming
 * none of the three hits every work item of an admitted role.
 */
export function memoryMatchesWork(
  applies: MemoryAppliesTo,
  work: MemoryWorkContext,
): boolean {
  if (!memoryAppliesToRole(applies, work.role_id)) return false;
  const conditioned =
    applies.capabilities.length > 0 ||
    applies.tags.length > 0 ||
    applies.paths.length > 0;
  if (!conditioned) return true;
  return (
    intersects(applies.capabilities, work.capabilities) ||
    intersects(applies.tags, work.tags) ||
    applies.paths.some((glob) =>
      work.paths.some((path) => globMatches(glob, path)),
    )
  );
}

/** On_match entries the work item hits, by key. */
export function matchedMemoryFor(
  items: readonly MemoryLoadItem[],
  work: MemoryWorkContext,
): MemoryLoadItem[] {
  return items
    .filter(
      (item) =>
        item.load === "on_match" && memoryMatchesWork(item.applies_to, work),
    )
    .sort(byMemoryLayerKey);
}

/**
 * The matching context of a work item: its required capability keys, and as
 * tags the card's template (`ui`, `design`, `release`…), the card's risk tags
 * and the work item's machine tags. Work items carry no path list yet.
 */
export function memoryWorkContext(
  role_id: string,
  card: Pick<Card, "template" | "risk_tags"> | undefined,
  workItem: Pick<WorkItem, "requirements"> | undefined,
): MemoryWorkContext {
  const capabilities = (workItem?.requirements?.capabilities ?? []).flatMap(
    (requirement) => {
      const parsed = parseCapabilityRequirement(requirement);
      return parsed.ok ? [parsed.value.key] : [];
    },
  );
  const tags = [
    ...(card?.template ? [card.template] : []),
    ...(card?.risk_tags ?? []),
    ...(workItem?.requirements?.tags ?? []),
  ];
  return {
    role_id,
    capabilities: [...new Set(capabilities)],
    tags: [...new Set(tags)],
    paths: [],
  };
}

/** One line, whitespace collapsed, cut to `max` code points with an ellipsis. */
export function condenseMemoryText(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("")}…`;
}

/** A summary line of an entry shown to an Agent. */
export interface MemoryBriefingItem {
  readonly key: string;
  readonly revision: number;
  readonly title: string;
  readonly summary: string;
  /** C-883: set for role, global and employee layers; absent = project. */
  readonly layer?: MemoryScope;
}

/** A pinned summary as the launch injects it. */
export interface MemoryPinnedLine extends MemoryBriefingItem {
  /** `- art/palette r3："…"`: what core.md carries, counted against the budget. */
  readonly line: string;
}

/**
 * Launch selection (plan §4 “启动”): the pinned entries a role gets, by key,
 * within the budget. Shared by the launch and the memory page's role preview
 * (C-885), so both show exactly what is injected.
 */
export interface MemoryPinnedSelection {
  /** Entries injected, in order, each with its line. */
  readonly selected: readonly MemoryPinnedLine[];
  /** Pinned entries of the role left out by the budget. */
  readonly omitted: number;
  /** Characters (code points) of the injected lines. */
  readonly chars: number;
  readonly budget: { readonly entries: number; readonly chars: number };
}

/** Work item selection (plan §4 “派工作项”): on_match summaries it hits. */
export interface MemoryMatchSelection {
  /** Entries pushed, by key, each summary condensed to the budget. */
  readonly selected: readonly MemoryBriefingItem[];
  /** Hitting entries left out by the budget. */
  readonly omitted: number;
  readonly budget: { readonly entries: number; readonly summary_chars: number };
}

/** C-883: how a line names a layer other than the project's. */
export const MEMORY_LAYER_TAGS: Readonly<Record<MemoryScope, string>> = {
  project: "",
  role: "（角色层）",
  global: "（全局层）",
  employee: "（员工笔记）",
};

/**
 * The core.md line of a pinned entry: summary folded to one quoted line.
 * Entries of other layers than the project's carry their layer after the
 * revision (`- review/checklist r2（角色层）："…"`).
 */
export function memoryPinnedLine(
  item: Pick<MemoryLoadItem, "key" | "revision" | "summary" | "layer">,
): string {
  return `- ${item.key} r${item.revision}${MEMORY_LAYER_TAGS[item.layer ?? "project"]}：${JSON.stringify(
    condenseMemoryText(item.summary, MEMORY_SUMMARY_MAX_LENGTH),
  )}`;
}

/** Layer of a briefing line, only when it is not the project's. */
const layerOf = (item: { layer?: MemoryScope | undefined }) =>
  item.layer && item.layer !== "project" ? { layer: item.layer } : {};

/**
 * The pinned entries a launch of `role_id` injects: ordered by key, cut at
 * the first entry that would exceed `budget.entries` lines or `budget.chars`
 * characters of lines; the rest are counted in `omitted`.
 */
export function selectPinnedMemory(
  items: readonly MemoryLoadItem[],
  role_id: string,
  budget: { readonly entries: number; readonly chars: number } = {
    entries: MEMORY_PINNED_MAX_ENTRIES,
    chars: MEMORY_PINNED_MAX_CHARS,
  },
): MemoryPinnedSelection {
  const pinned = pinnedMemoryFor(items, role_id);
  const selected: MemoryPinnedLine[] = [];
  let chars = 0;
  for (const item of pinned) {
    if (selected.length >= budget.entries) break;
    const line = memoryPinnedLine(item);
    const size = [...line].length;
    if (chars + size > budget.chars) break;
    selected.push({
      key: item.key,
      revision: item.revision,
      title: item.title,
      summary: item.summary,
      ...layerOf(item),
      line,
    });
    chars += size;
  }
  return { selected, omitted: pinned.length - selected.length, chars, budget };
}

/**
 * The on_match entries a work item hits, by key, at most `budget.entries`,
 * each summary condensed to `budget.summary_chars`.
 */
export function selectMatchedMemory(
  items: readonly MemoryLoadItem[],
  work: MemoryWorkContext,
  budget: { readonly entries: number; readonly summary_chars: number } = {
    entries: MEMORY_MATCH_MAX_ENTRIES,
    summary_chars: MEMORY_MATCH_SUMMARY_MAX,
  },
): MemoryMatchSelection {
  const matched = matchedMemoryFor(items, work);
  const selected = matched.slice(0, budget.entries).map((item) => ({
    key: item.key,
    revision: item.revision,
    title: item.title,
    summary: condenseMemoryText(item.summary, budget.summary_chars),
    ...layerOf(item),
  }));
  return { selected, omitted: matched.length - selected.length, budget };
}

export interface MemoryBriefingUpdate extends MemoryBriefingItem {
  /** The revision the session saw before; null when it is new to the session. */
  readonly from_revision: number | null;
  /** `记忆已更新：art/palette r1 → r2` */
  readonly line: string;
}

export interface MemoryBriefingRemoval {
  readonly key: string;
  readonly line: string;
}

/** C-883: a layer conflict PM Office has not been told about yet. */
export interface MemoryBriefingConflict {
  readonly key: string;
  readonly line: string;
}

/** What one `get_updates` tells the session about memory. */
export interface MemoryBriefing {
  /** On_match entries the work item hits that the session has not seen. */
  readonly matched: readonly MemoryBriefingItem[];
  /** Entries seen at an older revision, and pinned entries new to the session. */
  readonly updated: readonly MemoryBriefingUpdate[];
  /** Entries seen before that were retired or no longer apply. */
  readonly removed: readonly MemoryBriefingRemoval[];
  /** Lines left out by the budgets; `list_memory` still lists them. */
  readonly omitted: number;
  /** C-883: PM Office only, layer conflicts new to the session. */
  readonly conflicts?: readonly MemoryBriefingConflict[];
}

export interface MemoryBriefingResult {
  readonly briefing: MemoryBriefing;
  /** The session's view after this read: every entry that now applies. */
  readonly seen: readonly MemorySeen[];
}

function itemView(item: MemoryLoadItem): MemoryBriefingItem {
  return {
    key: item.key,
    revision: item.revision,
    title: item.title,
    summary: condenseMemoryText(item.summary, MEMORY_MATCH_SUMMARY_MAX),
    ...layerOf(item),
  };
}

const tagOf = (item: { layer?: MemoryScope | undefined }) =>
  MEMORY_LAYER_TAGS[item.layer ?? "project"];

/**
 * Compare what applies now (pinned for the role, plus on_match for the work
 * item) with what the session has seen. Everything that applies is recorded
 * as seen, also lines a budget left out: they stay one `list_memory` away
 * and are not pushed again on every read.
 */
export function memoryBriefing(
  items: readonly MemoryLoadItem[],
  role_id: string,
  work: MemoryWorkContext | undefined,
  seen: readonly MemorySeen[],
): MemoryBriefingResult {
  const now = new Map<
    string,
    { item: MemoryLoadItem; channel: MemoryChannel }
  >();
  for (const item of pinnedMemoryFor(items, role_id))
    now.set(item.entry_id, { item, channel: "pinned" });
  if (work)
    for (const item of matchedMemoryFor(items, work))
      if (!now.has(item.entry_id))
        now.set(item.entry_id, { item, channel: "on_match" });
  const before = new Map(seen.map((s) => [s.entry_id, s]));
  const matched: MemoryBriefingItem[] = [];
  const updated: MemoryBriefingUpdate[] = [];
  for (const { item, channel } of [...now.values()].sort((a, b) =>
    byMemoryLayerKey(a.item, b.item),
  )) {
    const prior = before.get(item.entry_id);
    if (prior?.revision === item.revision) continue;
    if (!prior && channel === "on_match") {
      matched.push(itemView(item));
      continue;
    }
    const from = prior?.revision ?? null;
    updated.push({
      ...itemView(item),
      from_revision: from,
      line:
        from === null
          ? `记忆已新增：${item.key} r${item.revision}${tagOf(item)}`
          : `记忆已更新：${item.key} r${from} → r${item.revision}${tagOf(item)}`,
    });
  }
  const removed = seen
    .filter((s) => !now.has(s.entry_id))
    .sort(byKey)
    .map((s) => ({ key: s.key, line: `记忆已作废或不再适用：${s.key}` }));
  const keptMatched = matched.slice(0, MEMORY_MATCH_MAX_ENTRIES);
  const keptUpdated = updated.slice(0, MEMORY_UPDATE_MAX_ENTRIES);
  return {
    briefing: {
      matched: keptMatched,
      updated: keptUpdated,
      removed,
      omitted:
        matched.length -
        keptMatched.length +
        updated.length -
        keptUpdated.length,
    },
    seen: [...now.values()].map(({ item, channel }) => ({
      entry_id: item.entry_id,
      key: item.key,
      revision: item.revision,
      channel,
    })),
  };
}

/** True when a briefing has nothing to tell. */
export function memoryBriefingEmpty(briefing: MemoryBriefing): boolean {
  return (
    briefing.matched.length === 0 &&
    briefing.updated.length === 0 &&
    briefing.removed.length === 0 &&
    briefing.omitted === 0 &&
    (briefing.conflicts?.length ?? 0) === 0
  );
}

/** What the launch shows: the role's pinned selection and the entry count. */
export interface MemoryLaunchBriefing {
  /** Active entries of the project, every load. */
  readonly total: number;
  readonly pinned: MemoryPinnedSelection;
  /**
   * C-883: entries loaded per layer (after merging) when any layer other
   * than the project's has one; absent for project memory alone.
   */
  readonly layers?: Readonly<Record<MemoryScope, number>>;
}

/**
 * The launch view and the seen rows that replace the session's old ones.
 * Every pinned entry of the role is recorded, also those the budget left
 * out (the launch counted them).
 */
export function memoryLaunchBriefing(
  items: readonly MemoryLoadItem[],
  role_id: string,
): { readonly launch: MemoryLaunchBriefing; readonly seen: MemorySeen[] } {
  const layers = Object.fromEntries(
    MEMORY_LAYER_ORDER.map((layer) => [
      layer,
      items.filter((item) => (item.layer ?? "project") === layer).length,
    ]),
  ) as Record<MemoryScope, number>;
  const layered = layers.role + layers.global + layers.employee > 0;
  return {
    launch: {
      total: items.length,
      pinned: selectPinnedMemory(items, role_id),
      ...(layered ? { layers } : {}),
    },
    seen: pinnedMemoryFor(items, role_id).map((item) => ({
      entry_id: item.entry_id,
      key: item.key,
      revision: item.revision,
      channel: "pinned",
    })),
  };
}

// ------------------------------------------------ capability guide migration

/** Memory key a project-level capability note (topic) migrates to. */
export const CAPABILITY_MEMORY_PREFIX = "capability/";

export function capabilityMemoryKey(topic: string): string {
  return `${CAPABILITY_MEMORY_PREFIX}${topic}`;
}

/** The topic of a migrated key, or undefined for any other key. */
export function capabilityTopicOfMemoryKey(key: string): string | undefined {
  if (!key.startsWith(CAPABILITY_MEMORY_PREFIX)) return undefined;
  const topic = key.slice(CAPABILITY_MEMORY_PREFIX.length);
  return topic.length > 0 && !topic.includes("/") ? topic : undefined;
}

/**
 * The memory content a project-level capability note migrates to (plan §7):
 * reference, on_match for work items requiring the capability named by the
 * topic, body = the note verbatim, so `get_capability_guide` reads back the
 * same text.
 */
export function capabilityNoteMemoryInput(topic: string, usage_note: string) {
  return {
    key: capabilityMemoryKey(topic),
    kind: "reference" as const,
    title: topic,
    summary: condenseMemoryText(usage_note, MEMORY_MATCH_SUMMARY_MAX),
    body: usage_note,
    load: "on_match" as const,
    applies_to: { capabilities: [topic] },
    sources: [{ kind: "quote" as const, ref: `能力说明 project/${topic}` }],
    reason: `迁移项目级能力说明 ${topic}（C-881）`,
  };
}
