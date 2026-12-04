import type { Decision } from "./entities.js";
import {
  MEMORY_BODY_MAX_LENGTH,
  type MemoryContentInput,
  type MemoryListItem,
  type MemorySource,
  type MemoryUsage,
} from "./memory.js";

/**
 * C-882: layered memory M2, governance (plan §8 M2). Pure rules only
 * (§20.2): which memory a resolved decision touches, which entries wait for
 * review because they are due or nobody has used them for long, usage
 * counts, the owner's per-group delegation of `owner_confirm` to PM Office,
 * and the lines the host appends to a `fact` ledger after a publication.
 */

// ------------------------------------------------------------------ usage

export const MEMORY_USAGE_NONE: MemoryUsage = {
  gets: 0,
  injections: 0,
  last_get_at: null,
  last_injected_at: null,
};

/** Kinds of use counted per entry. */
export type MemoryUseKind = "get" | "inject";

const later = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : a > b ? a : b;

/** The last time an Agent read or was given the entry; null when never. */
export function memoryLastUsed(usage: MemoryUsage | undefined): string | null {
  return usage ? later(usage.last_get_at, usage.last_injected_at) : null;
}

// --------------------------------------------------------- review queues

/** An entry nobody read or was given for this many days is listed for review. */
export const MEMORY_UNUSED_DAYS = 60;

/** Past its `review_after` date (YYYY-MM-DD, compared with `today`). */
export function memoryReviewDue(item: MemoryListItem, today: string): boolean {
  return (
    item.entry.status === "active" &&
    item.current?.review_after != null &&
    item.current.review_after <= today
  );
}

/**
 * Long unused: an active entry (not a `fact` ledger, which is read rarely
 * on purpose) that no Agent has read or been given for `days` days since
 * it last changed. The clock starts at the current revision, so a fresh
 * edit is never listed at once.
 */
export function memoryLongUnused(
  item: MemoryListItem,
  now: string,
  days = MEMORY_UNUSED_DAYS,
): boolean {
  if (item.entry.status !== "active" || item.entry.kind === "fact")
    return false;
  const since = later(
    memoryLastUsed(item.usage),
    item.current?.decided_at ?? item.current?.created_at ?? null,
  );
  if (since === null) return false;
  const at = Date.parse(now);
  const last = Date.parse(since);
  return (
    Number.isFinite(at) &&
    Number.isFinite(last) &&
    at - last >= days * 86_400_000
  );
}

// ------------------------------------------------------- key groups

/** The key's group (`art` of `art/palette`); null for a key without `/`. */
export function memoryKeyGroup(key: string): string | null {
  const at = key.indexOf("/");
  return at > 0 ? key.slice(0, at) : null;
}

const GROUP = /^[a-z0-9][a-z0-9._-]*$/;

export function validMemoryKeyGroup(group: unknown): group is string {
  return typeof group === "string" && group.length <= 64 && GROUP.test(group);
}

// -------------------------------------------------- decision reminders

/** Reminders consider decisions resolved at most this long ago. */
export const MEMORY_DECISION_REMINDER_WINDOW_MS = 24 * 3_600_000;
/** Entries named in one reminder; the rest are counted. */
export const MEMORY_DECISION_REMINDER_MAX = 10;
/** Card (or project) event telling PM Office to check memory after a decision. */
export const MEMORY_UPDATE_SUGGESTED = "memory_update_suggested";

export interface MemoryDecisionMatch {
  readonly entry_id: string;
  readonly key: string;
  readonly revision: number;
  readonly title: string;
  /** Why the decision touches the entry, in plain words. */
  readonly reasons: readonly string[];
}

const KEY_CHAR = "a-z0-9._\\-";
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `C-21#12`, `C-21`, `CDG-C-21#12` → `C-21`. */
function cardOfRef(ref: string): string | undefined {
  return /^(?:[A-Z][A-Z0-9]*-)?(C-[1-9]\d*)(?:#|$)/u.exec(ref)?.[1];
}

function decisionText(q: Decision): string {
  return [
    q.question,
    q.context,
    q.recommended,
    ...q.options.flatMap((o) => [o.key, o.description, o.impact]),
    q.resolution?.rationale ?? "",
    q.resolution?.raw_quote ?? "",
  ].join("\n");
}

/**
 * Which existing memory a decision touches, so PM Office can check whether
 * it needs updating. An active entry (confirmed current revision) matches
 * when
 * - one of its sources cites the decision itself (or the decision it
 *   amends), or a card the decision belongs to or affects (`C-21`,
 *   `C-21#12`); or
 * - the decision's text names the entry's key (`release/version`) or its
 *   group (`release/` or `release/*`).
 * Ordered by key; at most `max` are returned and the rest counted.
 */
export function memoryEntriesForDecision(
  q: Decision,
  items: readonly MemoryListItem[],
  max = MEMORY_DECISION_REMINDER_MAX,
): { readonly matches: MemoryDecisionMatch[]; readonly omitted: number } {
  const decisions = new Set([q.id, ...(q.amends ? [q.amends] : [])]);
  const cards = new Set<string>([
    ...(q.card_id ? [q.card_id] : []),
    ...q.affected_cards,
  ]);
  const text = decisionText(q);
  const named = (pattern: string) =>
    new RegExp(`(?<![${KEY_CHAR}/])${pattern}`, "u").test(text);
  const all: MemoryDecisionMatch[] = [];
  for (const item of items) {
    const r = item.current;
    if (
      item.entry.status !== "active" ||
      !r ||
      r.status !== "confirmed" ||
      r.id !== item.entry.current_revision_id
    )
      continue;
    const reasons: string[] = [];
    for (const s of r.sources as readonly MemorySource[]) {
      if (s.kind === "decision" && decisions.has(s.ref as Decision["id"]))
        reasons.push(`来源引用 ${s.ref}`);
      const card = s.kind === "card_entry" ? cardOfRef(s.ref) : undefined;
      if (card && cards.has(card)) reasons.push(`来源引用 ${s.ref}`);
    }
    const key = item.entry.key;
    const group = memoryKeyGroup(key);
    if (named(`${escapeRegExp(key)}(?![${KEY_CHAR}]|/[a-z0-9])`))
      reasons.push(`拍板提到 ${key}`);
    else if (group && named(`${escapeRegExp(group)}/(?:\\*|(?![a-z0-9]))`))
      reasons.push(`拍板提到 ${group}/ 组`);
    if (reasons.length)
      all.push({
        entry_id: item.entry.id,
        key,
        revision: r.number,
        title: r.title,
        reasons: [...new Set(reasons)],
      });
  }
  all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    matches: all.slice(0, max),
    omitted: Math.max(0, all.length - max),
  };
}

/** The reminder PM Office reads on the card (or project) timeline. */
export function memoryDecisionReminderBody(
  q: Decision,
  matches: readonly MemoryDecisionMatch[],
  omitted: number,
): string {
  const lines = matches.map(
    (m) => `- ${m.key} r${m.revision}「${m.title}」：${m.reasons.join("；")}`,
  );
  return [
    `拍板 ${q.id} 已有结论（${q.resolution?.option ?? "已处理"}），涉及以下项目记忆，请 PM Office 核对是否需要按结论更新：`,
    ...lines,
    ...(omitted > 0 ? [`另有 ${omitted} 条，用 list_memory 查。`] : []),
    "需要更新时直接编辑或处理提议；不需要更新可忽略。",
  ].join("\n");
}

// ------------------------------------------------------------- ledger

/** Where the host appends publication records unless the owner moved it. */
export const MEMORY_RELEASE_LEDGER_KEY = "release/ledger";
/** Ledger continuation keys: `release/ledger-2`, `release/ledger-3`, … */
export function memoryLedgerKey(base: string, part: number): string {
  return part <= 1 ? base : `${base}-${part}`;
}

/** One record the host appends to the ledger, traceable to its source. */
export type MemoryLedgerRecord =
  | {
      readonly source: "publication";
      /** The `artifact_publication_verified` event. */
      readonly event_id: string;
      /** Timeline entry of that event (`C-29#40`). */
      readonly entry_ref: string;
      readonly at: string;
      readonly decision_id: string;
      readonly attachment_id: string;
      readonly version: string;
      readonly version_code: number;
      readonly url: string;
      readonly sha256: string;
      /** Source commit of a release chain; null when the approval names none. */
      readonly source_commit: string | null;
    }
  | {
      readonly source: "human_action";
      /** The `human_action_completed` event. */
      readonly event_id: string;
      readonly entry_ref: string;
      readonly at: string;
      readonly human_action_id: string;
      readonly result: string;
    };

const LEDGER_RESULT_MAX = 200;
const flat = (text: string, max: number) => {
  const one = text.replace(/\s+/gu, " ").trim();
  return [...one].length > max
    ? `${[...one].slice(0, max - 1).join("")}…`
    : one;
};

/** `2026-12-04T10:12:05.000Z` → `2026-12-04 10:12 UTC`. */
function minute(at: string): string {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(at)
    ? `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`
    : at;
}

/** One Markdown list line per record. */
export function memoryLedgerLine(record: MemoryLedgerRecord): string {
  if (record.source === "publication")
    return `- ${minute(record.at)} 外发 ${record.version}（versionCode ${record.version_code}）· 签后 SHA-256 ${record.sha256} · 源提交 ${record.source_commit ?? "未记录"} · ${record.url} · 记录 ${record.entry_ref} · 授权 ${record.decision_id}`;
  return `- ${minute(record.at)} 待办 ${record.human_action_id} 结项：${flat(record.result || "未写结果", LEDGER_RESULT_MAX)} · 记录 ${record.entry_ref}`;
}

/** Where the record came from, as the revision's sources. */
export function memoryLedgerSources(
  record: MemoryLedgerRecord,
): MemorySource[] {
  return [
    { kind: "card_entry", ref: record.entry_ref },
    ...(record.source === "publication"
      ? [{ kind: "decision" as const, ref: record.decision_id }]
      : []),
  ];
}

/** The ledger body with one more line, or undefined when it would not fit. */
export function appendMemoryLedgerBody(
  body: string,
  line: string,
): string | undefined {
  const next = body === "" ? line : `${body.replace(/\n*$/u, "")}\n${line}`;
  return [...next].length > MEMORY_BODY_MAX_LENGTH ? undefined : next;
}

/** Content of a ledger entry the host starts (fact, only in the index). */
export function memoryLedgerContent(
  key: string,
  part: number,
  line: string,
  record: MemoryLedgerRecord,
): MemoryContentInput & { readonly kind: "fact"; readonly reason: string } {
  return {
    kind: "fact",
    title: part <= 1 ? "发版台账" : `发版台账（续 ${part}）`,
    summary:
      "系统在测试包外发成功和外发类待办结项时自动追加：版本号、versionCode、签后 SHA-256、源提交、外发地址和时间，每行附原始记录。",
    body: line,
    load: "on_demand",
    applies_to: { roles: [], capabilities: [], tags: [], paths: [] },
    sources: memoryLedgerSources(record),
    reason:
      part <= 1 ? `系统创建发版台账 ${key}` : `上一份台账已满，系统续写 ${key}`,
  };
}
