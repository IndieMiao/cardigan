import { credentialLikeContent } from "./capability-guide.js";
import type { Actor, ToolName } from "./entities.js";
import type { DomainError, Result } from "./errors.js";
import { validationFailed } from "./errors.js";
import { isAdminActor } from "./human-identity.js";

/**
 * C-880: layered memory, M1 (project layer). Pure rules only (§20.2): the
 * shapes of memory entries and their revisions, input validation, who may do
 * what, and every state transition. The store applies the plans returned
 * here inside one transaction and re-checks `memoryInvariantViolations`.
 *
 * - An entry is a stable slot (`scope` + `key`); its content lives in
 *   revisions. Old revisions are only re-marked, never deleted or edited.
 * - Revision statuses: proposed → confirmed | rejected | stale;
 *   confirmed → superseded. Nothing else moves.
 * - Every active entry has exactly one confirmed revision, its current one.
 * - `owner_confirm` entries take effect only through a human owner's action.
 * - A proposal whose base is no longer the current revision is stale.
 * - `fact` entries only grow: a new body keeps the current body as prefix.
 * - Rolling back writes a new revision copying an older one.
 */

/** Memory tools every role holds by default: read, search and propose. */
export const MEMORY_AGENT_TOOLS = [
  "list_memory",
  "get_memory",
  "search_memory",
  "propose_memory_change",
] as const satisfies readonly ToolName[];

/** PM Office's tool for handling proposals. */
export const MEMORY_REVIEW_TOOL = "review_memory_proposal" satisfies ToolName;

export const MEMORY_SCOPES = ["global", "role", "employee", "project"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

/**
 * C-883: one layer and whose it is: the project id (project), a role id
 * (role), an employee id (employee notes of a project), or "" (global).
 */
export interface MemorySpace {
  readonly scope: MemoryScope;
  readonly scope_ref: string;
}
/**
 * C-883 (M3) opens every layer: project (M1), role and global (cross-project,
 * the owner's), employee (an employee's own notes in a project).
 */
export const MEMORY_WRITABLE_SCOPES: readonly MemoryScope[] = MEMORY_SCOPES;

/** C-883: at most this many active notes per employee and project. */
export const MEMORY_EMPLOYEE_NOTES_MAX = 20;
/** C-883: summary + body characters of one employee's active notes in total. */
export const MEMORY_EMPLOYEE_NOTES_MAX_CHARS = 8000;

export const MEMORY_KINDS = ["rule", "reference", "fact"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_LOADS = ["pinned", "on_match", "on_demand"] as const;
export type MemoryLoad = (typeof MEMORY_LOADS)[number];

export const MEMORY_ENTRY_STATUSES = ["pending", "active", "retired"] as const;
export type MemoryEntryStatus = (typeof MEMORY_ENTRY_STATUSES)[number];

export const MEMORY_REVISION_STATUSES = [
  "proposed",
  "confirmed",
  "rejected",
  "superseded",
  "stale",
] as const;
export type MemoryRevisionStatus = (typeof MEMORY_REVISION_STATUSES)[number];

export const MEMORY_SOURCE_KINDS = [
  "decision",
  "card_entry",
  "repo",
  "quote",
] as const;
export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];

export const MEMORY_KEY_MAX_LENGTH = 64;
export const MEMORY_TITLE_MAX_LENGTH = 80;
export const MEMORY_SUMMARY_MAX_LENGTH = 300;
export const MEMORY_BODY_MAX_LENGTH = 8000;
export const MEMORY_REASON_MAX_LENGTH = 500;
export const MEMORY_NOTE_MAX_LENGTH = 500;
export const MEMORY_SOURCES_MAX = 10;
export const MEMORY_ASSETS_MAX = 12;
export const MEMORY_APPLIES_MAX = 20;
/** Plain-language lines the owner reads in Needs You. */
export const MEMORY_OWNER_SUMMARY_LINES = 3;
export const MEMORY_OWNER_SUMMARY_LINE_MAX = 100;

export interface MemoryAppliesTo {
  readonly roles: readonly string[];
  readonly capabilities: readonly string[];
  readonly tags: readonly string[];
  readonly paths: readonly string[];
}

export interface MemorySource {
  readonly kind: MemorySourceKind;
  readonly ref: string;
  readonly note?: string;
}

export const MEMORY_ASSET_POLARITIES = [
  "positive",
  "negative",
  "neutral",
] as const;
export type MemoryAssetPolarity = (typeof MEMORY_ASSET_POLARITIES)[number];

/** A reference image as one revision uses it: 正例 / 反例 / 说明. */
export interface MemoryAssetRef {
  readonly asset_id: string;
  readonly caption: string;
  readonly polarity: MemoryAssetPolarity;
}

/** Everything a revision says; copied verbatim by a rollback. */
export interface MemoryContent {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  /** Reference images bound to this entry, in display order. */
  readonly assets: readonly MemoryAssetRef[];
  readonly applies_to: MemoryAppliesTo;
  readonly load: MemoryLoad;
  readonly sources: readonly MemorySource[];
  /** ISO date (YYYY-MM-DD) after which the entry should be reviewed. */
  readonly review_after: string | null;
}

export type MemoryAuthor =
  /** C-987: `member_id` names the administrator; absent before C-987. */
  | { readonly kind: "human"; readonly member_id?: string }
  | { readonly kind: "system" }
  | {
      readonly kind: "assignment";
      readonly assignment_id: string;
      readonly role_id: string;
      /** C-883: set on an employee's own notes (the employee layer). */
      readonly employee_id?: string;
    };

export interface MemoryEntry {
  readonly id: string;
  readonly project_id: string;
  readonly scope: MemoryScope;
  /** Project id for `project`; role, employee id, or "" for `global`. */
  readonly scope_ref: string;
  readonly key: string;
  readonly kind: MemoryKind;
  readonly owner_confirm: boolean;
  readonly status: MemoryEntryStatus;
  /** Why the entry was retired (作废); null unless retired. */
  readonly retired_reason: string | null;
  readonly current_revision_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MemoryRevision extends MemoryContent {
  readonly id: string;
  readonly entry_id: string;
  /** 1, 2, … per entry; shown as `key rN`. */
  readonly number: number;
  readonly status: MemoryRevisionStatus;
  /** `retire`: a proposal to retire the entry (content copies the base). */
  readonly change: "update" | "retire";
  /** The proposal PM Office edited into this revision (accept_with_edits). */
  readonly edited_from: string | null;
  /** The confirmed revision this one was written against (null: new entry). */
  readonly base_revision_id: string | null;
  /** Who acts next on a proposal: PM Office, or the human owner. */
  readonly review_stage: "pm" | "owner" | null;
  readonly reason: string;
  readonly author: MemoryAuthor;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly decided_by: MemoryAuthor | null;
  readonly decision_note: string | null;
  /** Revision a rollback copied. */
  readonly rolled_back_from: string | null;
  /** Three plain lines for the owner's confirmation in Needs You. */
  readonly owner_summary: readonly string[] | null;
  /**
   * C-882: PM Office confirmed this revision of an `owner_confirm` entry
   * under the owner's delegation of the key's group (`release`). Absent
   * otherwise, and on every revision written before C-882.
   */
  readonly owner_delegation?: string;
}

/** One entry with all of its revisions, as the transitions read it. */
export interface MemorySnapshot {
  readonly entry: MemoryEntry | undefined;
  readonly revisions: readonly MemoryRevision[];
}

/** Who is acting, in memory terms. Derived from the token or session only. */
export type MemoryPrincipal =
  /** C-987: the administrator; `member_id` is recorded when known. */
  | { readonly kind: "owner"; readonly member_id?: string }
  | { readonly kind: "system" }
  | {
      readonly kind: "pm_office";
      readonly assignment_id: string;
      readonly role_id: string;
      /** C-883: the Assignment's employee, for the employee layer. */
      readonly employee_id?: string;
    }
  | {
      readonly kind: "agent";
      readonly assignment_id: string;
      readonly role_id: string;
      readonly employee_id?: string;
    };

export function memoryAuthorOf(principal: MemoryPrincipal): MemoryAuthor {
  if (principal.kind === "owner")
    return principal.member_id
      ? { kind: "human", member_id: principal.member_id }
      : { kind: "human" };
  if (principal.kind === "system") return { kind: "system" };
  return {
    kind: "assignment",
    assignment_id: principal.assignment_id,
    role_id: principal.role_id,
  };
}

/**
 * Map an authenticated actor to a memory principal. Only a standing PM in
 * Office mode handles proposals; every other Assignment reads and proposes.
 * A human actor counts as the owner: callers verify the active owner first.
 */
export function memoryPrincipal(
  actor: Actor,
  assignment?: {
    readonly scope: string;
    readonly role_id: string;
    readonly standing_mode?: string | undefined;
    readonly employee_id?: string | undefined;
  },
): MemoryPrincipal {
  if (actor.kind === "human") {
    // C-987: only the administrator approves memory (plan appendix A).
    if (!isAdminActor(actor)) throw new Error("仅管理员可以审批记忆");
    return { kind: "owner", member_id: actor.member_id };
  }
  if (actor.kind !== "assignment") return { kind: "system" };
  const ids = {
    assignment_id: actor.assignment_id,
    role_id: actor.role_id,
    ...(assignment?.employee_id ? { employee_id: assignment.employee_id } : {}),
  };
  return isMemoryReviewer(assignment)
    ? { kind: "pm_office", ...ids }
    : { kind: "agent", ...ids };
}

/** PM Office: the project's standing PM in Office mode. */
export function isMemoryReviewer(
  assignment:
    | {
        readonly scope: string;
        readonly role_id: string;
        readonly standing_mode?: string | undefined;
      }
    | undefined,
): boolean {
  return (
    assignment?.scope === "standing" &&
    assignment.role_id === "pm" &&
    assignment.standing_mode === "office"
  );
}

// ---------------------------------------------------------------- validation

/** `art/palette`: segments of lowercase letters, digits, `.`, `_`, `-`. */
const KEY = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ASSET = /^MA-[1-9]\d*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
const LINE_CONTROL = /[\u0000-\u001f\u007f]/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
const PATH = /^[^\s\u0000-\u001f]+$/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
const FILENAME_CONTROL = /[\u0000-\u001f\u007f]/g;

const length = (text: string) => [...text].length;

export function validateMemoryKey(input: unknown): Result<string> {
  if (
    typeof input !== "string" ||
    input.length > MEMORY_KEY_MAX_LENGTH ||
    !KEY.test(input)
  )
    return validationFailed(
      "记忆键须为小写字母、数字、点、下划线或连字符，可用 / 分组，最长 64 个字符",
    );
  return { ok: true, value: input };
}

export function validateMemoryScope(input: unknown): Result<MemoryScope> {
  if (
    typeof input !== "string" ||
    !(MEMORY_SCOPES as readonly string[]).includes(input)
  )
    return validationFailed("记忆层级只能是 global、role、employee 或 project");
  return { ok: true, value: input as MemoryScope };
}

function enumOf<T extends string>(
  input: unknown,
  values: readonly T[],
  message: string,
): Result<T> {
  return typeof input === "string" &&
    (values as readonly string[]).includes(input)
    ? { ok: true, value: input as T }
    : validationFailed(message);
}

export const validateMemoryKind = (input: unknown) =>
  enumOf(input, MEMORY_KINDS, "记忆类型只能是 rule、reference 或 fact");
export const validateMemoryLoad = (input: unknown) =>
  enumOf(input, MEMORY_LOADS, "加载方式只能是 pinned、on_match 或 on_demand");

/** Text with normalized line ends, trimmed, bounded and credential-free. */
function text(
  input: unknown,
  label: string,
  max: number,
  options: { readonly singleLine?: boolean; readonly empty?: boolean } = {},
): Result<string> {
  if (typeof input !== "string") return validationFailed(`${label}必须是文本`);
  const value = input.replace(/\r\n?/g, "\n").trim();
  if (value.length === 0 && !options.empty)
    return validationFailed(`${label}不能为空`);
  if (length(value) > max)
    return validationFailed(`${label}最长 ${max} 个字符`);
  if ((options.singleLine ? LINE_CONTROL : CONTROL).test(value))
    return validationFailed(
      options.singleLine
        ? `${label}只能是一行文字`
        : `${label}不能包含控制字符`,
    );
  const credential = credentialLikeContent(value);
  if (credential !== null)
    return validationFailed(
      `${label}看起来包含凭据（${credential}）；记忆只写规则和受管文件路径，不写值`,
    );
  return { ok: true, value };
}

function tokens(
  input: unknown,
  label: string,
  pattern: RegExp = TOKEN,
): Result<readonly string[]> {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.length > MEMORY_APPLIES_MAX)
    return validationFailed(`${label}最多 ${MEMORY_APPLIES_MAX} 项`);
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string" || item.length > 200 || !pattern.test(item))
      return validationFailed(`${label}含有无效的值`);
    if (!out.includes(item)) out.push(item);
  }
  return { ok: true, value: out };
}

export function validateMemoryAppliesTo(
  input: unknown,
): Result<MemoryAppliesTo> {
  if (input === undefined || input === null)
    return {
      ok: true,
      value: { roles: [], capabilities: [], tags: [], paths: [] },
    };
  if (typeof input !== "object" || Array.isArray(input))
    return validationFailed("applies_to 必须是对象");
  const record = input as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (k) => !["roles", "capabilities", "tags", "paths"].includes(k),
    )
  )
    return validationFailed(
      "applies_to 只能有 roles、capabilities、tags、paths",
    );
  const roles = tokens(record.roles, "适用角色");
  if (!roles.ok) return roles;
  const capabilities = tokens(record.capabilities, "适用能力");
  if (!capabilities.ok) return capabilities;
  const tags = tokens(record.tags, "适用标签");
  if (!tags.ok) return tags;
  const paths = tokens(record.paths, "适用路径", PATH);
  if (!paths.ok) return paths;
  if (paths.value.some((p) => p.startsWith("/") || p.split("/").includes("..")))
    return validationFailed("适用路径须为仓库内的相对路径");
  return {
    ok: true,
    value: {
      roles: roles.value,
      capabilities: capabilities.value,
      tags: tags.value,
      paths: paths.value,
    },
  };
}

export function validateMemorySources(
  input: unknown,
  required: boolean,
): Result<readonly MemorySource[]> {
  if (input === undefined || input === null) {
    if (required)
      return validationFailed("提议必须带来源（sources），说明依据哪里");
    return { ok: true, value: [] };
  }
  if (!Array.isArray(input) || input.length > MEMORY_SOURCES_MAX)
    return validationFailed(`来源最多 ${MEMORY_SOURCES_MAX} 条`);
  if (required && input.length === 0)
    return validationFailed("提议必须带来源（sources），说明依据哪里");
  const out: MemorySource[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return validationFailed("每条来源必须是对象");
    const { kind, ref, note, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length > 0)
      return validationFailed("来源只能有 kind、ref、note");
    const k = enumOf(kind, MEMORY_SOURCE_KINDS, "来源类型无效");
    if (!k.ok) return k;
    const r = text(ref, "来源引用", 300, { singleLine: true });
    if (!r.ok) return r;
    if (note === undefined) out.push({ kind: k.value, ref: r.value });
    else {
      const n = text(note, "来源说明", 200, { singleLine: true });
      if (!n.ok) return n;
      out.push({ kind: k.value, ref: r.value, note: n.value });
    }
  }
  return { ok: true, value: out };
}

export function validateMemoryReason(
  input: unknown,
  required: boolean,
): Result<string> {
  if ((input === undefined || input === null || input === "") && !required)
    return { ok: true, value: "" };
  if (input === undefined || input === null)
    return validationFailed("提议必须写理由（reason）");
  return text(input, "理由", MEMORY_REASON_MAX_LENGTH);
}

export function validateMemoryOwnerSummary(
  input: unknown,
): Result<readonly string[]> {
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    input.length > MEMORY_OWNER_SUMMARY_LINES
  )
    return validationFailed(
      `给所有者的概述须为 1 到 ${MEMORY_OWNER_SUMMARY_LINES} 行`,
    );
  const out: string[] = [];
  for (const line of input) {
    const v = text(line, "概述", MEMORY_OWNER_SUMMARY_LINE_MAX, {
      singleLine: true,
    });
    if (!v.ok) return v;
    out.push(v.value);
  }
  return { ok: true, value: out };
}

/**
 * A revision's image list: `MA-n` strings or `{asset_id, caption, polarity}`
 * (caption ≤200 chars, polarity defaults to neutral). Duplicates are refused.
 */
export function validateMemoryAssetRefs(
  input: unknown,
): Result<readonly MemoryAssetRef[]> {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.length > MEMORY_ASSETS_MAX)
    return validationFailed(`参考图最多 ${MEMORY_ASSETS_MAX} 张`);
  const out: MemoryAssetRef[] = [];
  for (const raw of input) {
    const record =
      typeof raw === "string"
        ? { asset_id: raw }
        : raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : undefined;
    if (!record) return validationFailed("参考图须为编号或对象");
    const { asset_id, caption, polarity, ...rest } = record;
    if (Object.keys(rest).length > 0)
      return validationFailed("参考图只能有 asset_id、caption、polarity");
    if (typeof asset_id !== "string" || !ASSET.test(asset_id))
      return validationFailed("参考图编号无效");
    if (out.some((a) => a.asset_id === asset_id))
      return validationFailed(`参考图 ${asset_id} 重复`);
    const c =
      caption === undefined
        ? { ok: true as const, value: "" }
        : text(caption, "图片说明", 200, { singleLine: true, empty: true });
    if (!c.ok) return c;
    const pol =
      polarity === undefined
        ? { ok: true as const, value: "neutral" as const }
        : enumOf(
            polarity,
            MEMORY_ASSET_POLARITIES,
            "图片标记只能是 positive、negative 或 neutral",
          );
    if (!pol.ok) return pol;
    out.push({ asset_id, caption: c.value, polarity: pol.value });
  }
  return { ok: true, value: out };
}

/** The editable fields of a revision; omitted ones inherit from `base`. */
export interface MemoryContentInput {
  readonly title?: unknown;
  readonly summary?: unknown;
  readonly body?: unknown;
  readonly assets?: unknown;
  readonly applies_to?: unknown;
  readonly load?: unknown;
  readonly sources?: unknown;
  readonly review_after?: unknown;
}

/**
 * Validate a revision's content. Without `base` (a new entry) title, summary
 * and body are required; with it, missing fields keep the base's value
 * (sources never inherit: each revision states its own).
 */
export function validateMemoryContent(
  input: MemoryContentInput,
  base: MemoryContent | undefined,
  options: { readonly sourcesRequired: boolean },
): Result<MemoryContent> {
  const pick = <T>(
    value: unknown,
    inherited: T | undefined,
    check: (v: unknown) => Result<T>,
  ): Result<T> =>
    value === undefined && inherited !== undefined
      ? { ok: true, value: inherited }
      : check(value);
  const title = pick(input.title, base?.title, (v) =>
    text(v, "标题", MEMORY_TITLE_MAX_LENGTH, { singleLine: true }),
  );
  if (!title.ok) return title;
  const summary = pick(input.summary, base?.summary, (v) =>
    text(v, "摘要", MEMORY_SUMMARY_MAX_LENGTH),
  );
  if (!summary.ok) return summary;
  const body = pick(input.body, base?.body, (v) =>
    text(v, "正文", MEMORY_BODY_MAX_LENGTH, { empty: true }),
  );
  if (!body.ok) return body;
  const assets = pick(input.assets, base?.assets, validateMemoryAssetRefs);
  if (!assets.ok) return assets;
  const applies = pick(
    input.applies_to,
    base?.applies_to,
    validateMemoryAppliesTo,
  );
  if (!applies.ok) return applies;
  const load = pick(input.load, base?.load ?? "on_demand", validateMemoryLoad);
  if (!load.ok) return load;
  const sources = validateMemorySources(input.sources, options.sourcesRequired);
  if (!sources.ok) return sources;
  const review = pick(
    input.review_after,
    base?.review_after ?? null,
    (v): Result<string | null> => {
      if (v === null || v === undefined) return { ok: true, value: null };
      if (typeof v !== "string" || !DATE.test(v) || Number.isNaN(Date.parse(v)))
        return validationFailed("复核日期须为 YYYY-MM-DD");
      return { ok: true, value: v };
    },
  );
  if (!review.ok) return review;
  return {
    ok: true,
    value: {
      title: title.value,
      summary: summary.value,
      body: body.value,
      assets: assets.value,
      applies_to: applies.value,
      load: load.value,
      sources: sources.value,
      review_after: review.value,
    },
  };
}

// ---------------------------------------------------------- state machine

const REVISION_TRANSITIONS: Readonly<
  Record<MemoryRevisionStatus, readonly MemoryRevisionStatus[]>
> = {
  // superseded: PM Office accepted it with edits as a new revision.
  proposed: ["confirmed", "rejected", "stale", "superseded"],
  confirmed: ["superseded"],
  rejected: [],
  superseded: [],
  stale: [],
};

export function canTransitionMemoryRevision(
  from: MemoryRevisionStatus,
  to: MemoryRevisionStatus,
): boolean {
  return REVISION_TRANSITIONS[from].includes(to);
}

/** Event types written to the memory event log, one per write. */
export const MEMORY_EVENT_TYPES = [
  "memory_change_proposed",
  "memory_proposal_reviewed",
  "memory_owner_decided",
  "memory_edited",
  "memory_retired",
  "memory_restored",
  "memory_rolled_back",
  "memory_owner_confirm_changed",
  "memory_asset_uploaded",
  // C-882: the host appended a publication record to a fact ledger.
  "memory_ledger_appended",
  // C-882: the owner delegated (or took back) a key group's owner_confirm.
  "memory_owner_delegation_changed",
  // C-884: a `repo:` source of the current revision changed on the baseline.
  "memory_source_drifted",
] as const;
export type MemoryEventType = (typeof MEMORY_EVENT_TYPES)[number];

/** What the store writes for one transition, all in one transaction. */
export interface MemoryPlan {
  /** Entry row after the change (insert when new, else update). */
  readonly entry: MemoryEntry;
  readonly entry_is_new: boolean;
  /** New revision rows. */
  readonly inserts: readonly MemoryRevision[];
  /** Existing revisions with their new status and decision fields. */
  readonly updates: readonly MemoryRevision[];
  readonly event: {
    readonly type: MemoryEventType;
    readonly payload: Readonly<Record<string, unknown>>;
  };
  /** The revision the caller asked about (new or decided). */
  readonly revision_id: string | null;
}

/** Ids the store allocates up front; the plan never invents ids. */
export interface MemoryIds {
  readonly entry_id: string;
  readonly revision_id: string;
}

function illegal(message: string): { ok: false; error: DomainError } {
  return { ok: false, error: { code: "illegal_transition", message } };
}
function unauthorized(message: string): { ok: false; error: DomainError } {
  return { ok: false, error: { code: "unauthorized", message } };
}
function notFound(message: string): { ok: false; error: DomainError } {
  return { ok: false, error: { code: "not_found", message } };
}
function stale(message: string): { ok: false; error: DomainError } {
  return { ok: false, error: { code: "stale_target", message } };
}

const STALE_MESSAGE =
  "提议期间记忆已被修改，提议已过期；请基于当前版本重新提议";

export function currentMemoryRevision(
  snapshot: MemorySnapshot,
): MemoryRevision | undefined {
  const id = snapshot.entry?.current_revision_id;
  return id ? snapshot.revisions.find((r) => r.id === id) : undefined;
}

/**
 * Was this revision ever the entry's confirmed content? A superseded
 * revision was, unless PM Office replaced the proposal with an edited copy.
 */
export function wasEffective(
  snapshot: MemorySnapshot,
  revision: MemoryRevision,
): boolean {
  if (revision.status === "confirmed") return true;
  return (
    revision.status === "superseded" &&
    !snapshot.revisions.some((r) => r.edited_from === revision.id)
  );
}

function nextNumber(snapshot: MemorySnapshot): number {
  return snapshot.revisions.reduce((n, r) => Math.max(n, r.number), 0) + 1;
}

/** fact entries only grow: the new body keeps the current body as prefix. */
function factAppendOnly(
  kind: MemoryKind,
  current: MemoryRevision | undefined,
  body: string,
): Result<true> {
  if (kind !== "fact" || !current) return { ok: true, value: true };
  if (!body.startsWith(current.body))
    return illegal("fact 类记忆只追加：新正文必须保留现有正文，更正请追加一条");
  return { ok: true, value: true };
}

function contentOf(revision: MemoryRevision): MemoryContent {
  return {
    title: revision.title,
    summary: revision.summary,
    body: revision.body,
    assets: revision.assets,
    applies_to: revision.applies_to,
    load: revision.load,
    sources: revision.sources,
    review_after: revision.review_after,
  };
}

export function memoryContentOf(revision: MemoryRevision): MemoryContent {
  return contentOf(revision);
}

/**
 * Make `confirmed` the entry's current revision: the old current one is
 * superseded and every other open proposal turns stale (its base is gone).
 * A confirmed `retire` revision retires the entry with its reason.
 */
function confirmInto(
  snapshot: MemorySnapshot,
  entry: MemoryEntry,
  confirmed: MemoryRevision,
  now: string,
  by: MemoryAuthor,
  skip: readonly string[] = [],
): {
  entry: MemoryEntry;
  updates: MemoryRevision[];
  staled: string[];
  superseded: string | null;
} {
  const updates: MemoryRevision[] = [];
  const staled: string[] = [];
  let superseded: string | null = null;
  for (const revision of snapshot.revisions) {
    if (revision.id === confirmed.id || skip.includes(revision.id)) continue;
    if (revision.status === "confirmed") {
      updates.push({ ...revision, status: "superseded" });
      superseded = revision.id;
    } else if (revision.status === "proposed") {
      updates.push({
        ...revision,
        status: "stale",
        review_stage: null,
        decided_at: now,
        decided_by: by,
        decision_note: "提议期间记忆已被修改",
      });
      staled.push(revision.id);
    }
  }
  const retire = confirmed.change === "retire";
  return {
    entry: {
      ...entry,
      status: retire ? "retired" : "active",
      retired_reason: retire ? confirmed.reason || "未写原因" : null,
      current_revision_id: confirmed.id,
      updated_at: now,
    },
    updates,
    staled,
    superseded,
  };
}

export interface MemoryProposalInput extends MemoryContentInput {
  readonly scope: MemoryScope;
  readonly scope_ref: string;
  readonly key: string;
  /** Required for a new entry; must match an existing entry. */
  readonly kind?: unknown;
  /** Only for a new entry. */
  readonly owner_confirm?: unknown;
  readonly reason?: unknown;
  /** `retire` proposes retiring the entry (no content fields). */
  readonly change?: unknown;
}

function entryFor(
  snapshot: MemorySnapshot,
  input: MemoryProposalInput,
  project_id: string,
  ids: MemoryIds,
  now: string,
): Result<{ entry: MemoryEntry; isNew: boolean }> {
  const existing = snapshot.entry;
  if (existing) {
    if (existing.status === "retired")
      return illegal("该记忆已作废，先恢复再修改");
    if (input.kind !== undefined && input.kind !== existing.kind)
      return illegal("记忆类型创建后不能修改");
    if (
      input.owner_confirm !== undefined &&
      input.owner_confirm !== existing.owner_confirm
    )
      return illegal("“需所有者确认”只能由所有者在记忆页切换");
    return { ok: true, value: { entry: existing, isNew: false } };
  }
  const kind = validateMemoryKind(input.kind);
  if (!kind.ok) return kind;
  if (
    input.owner_confirm !== undefined &&
    typeof input.owner_confirm !== "boolean"
  )
    return validationFailed("owner_confirm 必须是布尔值");
  // Anyone may ask for stricter handling; nobody but the owner relaxes it.
  const owner_confirm = input.owner_confirm === true;
  return {
    ok: true,
    value: {
      isNew: true,
      entry: {
        id: ids.entry_id,
        project_id,
        scope: input.scope,
        scope_ref: input.scope_ref,
        key: input.key,
        kind: kind.value,
        owner_confirm,
        status: "pending",
        retired_reason: null,
        current_revision_id: null,
        created_at: now,
        updated_at: now,
      },
    },
  };
}

const CONTENT_KEYS = [
  "title",
  "summary",
  "body",
  "assets",
  "applies_to",
  "load",
  "review_after",
] as const;

function blankRevision(
  snapshot: MemorySnapshot,
  entry: MemoryEntry,
  content: MemoryContent,
  fields: {
    readonly id: string;
    readonly reason: string;
    readonly author: MemoryAuthor;
    readonly now: string;
    readonly change?: "update" | "retire";
    readonly edited_from?: string | null;
    readonly rolled_back_from?: string | null;
  },
): MemoryRevision {
  return {
    ...content,
    id: fields.id,
    entry_id: entry.id,
    number: nextNumber(snapshot),
    status: "proposed",
    change: fields.change ?? "update",
    edited_from: fields.edited_from ?? null,
    base_revision_id: currentMemoryRevision(snapshot)?.id ?? null,
    review_stage: null,
    reason: fields.reason,
    author: fields.author,
    created_at: fields.now,
    decided_at: null,
    decided_by: null,
    decision_note: null,
    rolled_back_from: fields.rolled_back_from ?? null,
    owner_summary: null,
  };
}

/**
 * Anyone (Agent, PM Office, owner, host) proposes a change, a new entry, or
 * (`change: "retire"`) retiring an entry. Agents and PM Office must give
 * sources and a reason. The proposal waits for PM Office (or the owner).
 */
export function proposeMemoryChange(
  snapshot: MemorySnapshot,
  input: MemoryProposalInput,
  context: {
    readonly project_id: string;
    readonly principal: MemoryPrincipal;
    readonly ids: MemoryIds;
    readonly now: string;
  },
): Result<MemoryPlan> {
  const { principal, now, ids } = context;
  if (input.scope !== "project")
    return unauthorized(
      "只有项目层记忆走提议；角色层和全局层由所有者在记忆页维护，员工笔记直接写",
    );
  const change = input.change ?? "update";
  if (change !== "update" && change !== "retire")
    return validationFailed("change 只能是 update 或 retire");
  const agent = principal.kind === "agent" || principal.kind === "pm_office";
  const current = currentMemoryRevision(snapshot);
  if (change === "retire") {
    if (snapshot.entry?.status !== "active" || !current)
      return illegal("只有生效中的记忆可以提议作废");
    if (CONTENT_KEYS.some((k) => input[k] !== undefined))
      return validationFailed("提议作废时不能同时修改内容");
  }
  const resolved = entryFor(snapshot, input, context.project_id, ids, now);
  if (!resolved.ok) return resolved;
  const { entry, isNew } = resolved.value;
  const content = validateMemoryContent(
    input,
    current ? contentOf(current) : undefined,
    { sourcesRequired: agent },
  );
  if (!content.ok) return content;
  const reason = validateMemoryReason(
    input.reason,
    agent || change === "retire",
  );
  if (!reason.ok) return reason;
  const fact = factAppendOnly(entry.kind, current, content.value.body);
  if (!fact.ok) return fact;
  const revision: MemoryRevision = {
    ...blankRevision(snapshot, entry, content.value, {
      id: ids.revision_id,
      reason: reason.value,
      author: memoryAuthorOf(principal),
      now,
      change,
    }),
    review_stage: "pm",
  };
  return {
    ok: true,
    value: {
      entry: isNew ? entry : { ...entry, updated_at: now },
      entry_is_new: isNew,
      inserts: [revision],
      updates: [],
      revision_id: revision.id,
      event: {
        type: "memory_change_proposed",
        payload: {
          key: entry.key,
          revision: revision.number,
          change,
          base_revision_id: revision.base_revision_id,
          new_entry: isNew,
          sources: revision.sources.length,
        },
      },
    },
  };
}

function findProposal(
  snapshot: MemorySnapshot,
  revision_id: string,
): Result<MemoryRevision> {
  const revision = snapshot.revisions.find((r) => r.id === revision_id);
  if (!revision || !snapshot.entry) return notFound("没有这条记忆提议");
  if (revision.status === "stale") return stale(STALE_MESSAGE);
  if (revision.status !== "proposed") return illegal("该提议已处理");
  return { ok: true, value: revision };
}

/** Default three lines for the owner when PM Office gives none. */
export function defaultMemoryOwnerSummary(
  entry: MemoryEntry,
  revision: MemoryRevision,
  current: MemoryRevision | undefined,
): readonly string[] {
  const cut = (value: string) => {
    const flat = value.replace(/\s+/g, " ").trim();
    return length(flat) > MEMORY_OWNER_SUMMARY_LINE_MAX
      ? `${[...flat].slice(0, MEMORY_OWNER_SUMMARY_LINE_MAX - 1).join("")}…`
      : flat;
  };
  const head =
    revision.change === "retire"
      ? `作废记忆「${revision.title}」（${entry.key}）`
      : current
        ? `修改记忆「${revision.title}」（${entry.key}，r${current.number} → r${revision.number}）`
        : `新增记忆「${revision.title}」（${entry.key}）`;
  return [
    cut(head),
    cut(
      revision.change === "retire"
        ? `作废后不再提供给 Agent，内容和历史保留`
        : `内容：${revision.summary}`,
    ),
    cut(`理由：${revision.reason || "未写"}`),
  ];
}

function noteOf(input: unknown): Result<string> {
  return input === undefined
    ? { ok: true, value: "" }
    : text(input, "处理说明", MEMORY_NOTE_MAX_LENGTH, { empty: true });
}

function ownerSummaryOf(
  input: unknown,
  entry: MemoryEntry,
  revision: MemoryRevision,
  current: MemoryRevision | undefined,
): Result<readonly string[]> {
  return input === undefined
    ? { ok: true, value: defaultMemoryOwnerSummary(entry, revision, current) }
    : validateMemoryOwnerSummary(input);
}

/** Edits PM Office may make when accepting a proposal (content fields only). */
export type MemoryProposalEdits = Pick<
  MemoryContentInput,
  (typeof CONTENT_KEYS)[number]
>;

/**
 * PM Office handles a proposal at the PM stage: accept, reject, or accept
 * with edits (a new revision copying the proposal plus the edits; the
 * proposal itself becomes superseded). On an `owner_confirm` entry an
 * acceptance only forwards to the owner: nothing takes effect until the
 * owner confirms.
 */
export function reviewMemoryProposal(
  snapshot: MemorySnapshot,
  input: {
    readonly revision_id: string;
    readonly verdict: "accept" | "reject" | "accept_with_edits";
    readonly note?: unknown;
    readonly owner_summary?: unknown;
    readonly edits?: MemoryProposalEdits;
  },
  context: {
    readonly principal: MemoryPrincipal;
    readonly now: string;
    /** Id for the edited revision (accept_with_edits). */
    readonly revision_id?: string;
    /** C-882: key groups whose owner confirmation the owner delegated to PM. */
    readonly owner_delegations?: readonly string[];
  },
): Result<MemoryPlan> {
  const { principal, now } = context;
  if (principal.kind !== "pm_office")
    return unauthorized("只有 PM Office 可以处理记忆提议");
  const found = findProposal(snapshot, input.revision_id);
  if (!found.ok) return found;
  const proposal = found.value;
  const entry = snapshot.entry as MemoryEntry;
  if (proposal.review_stage !== "pm")
    return illegal("该提议已转所有者确认，等待所有者处理");
  const note = noteOf(input.note);
  if (!note.ok) return note;
  const by = memoryAuthorOf(principal);
  const decided = {
    review_stage: null,
    decided_at: now,
    decided_by: by,
    decision_note: note.value || null,
  } as const;
  if (input.verdict === "reject")
    return {
      ok: true,
      value: {
        entry: { ...entry, updated_at: now },
        entry_is_new: false,
        inserts: [],
        updates: [{ ...proposal, status: "rejected", ...decided }],
        revision_id: proposal.id,
        event: {
          type: "memory_proposal_reviewed",
          payload: {
            key: entry.key,
            revision: proposal.number,
            outcome: "rejected",
          },
        },
      },
    };
  if (input.verdict !== "accept" && input.verdict !== "accept_with_edits")
    return validationFailed(
      "verdict 只能是 accept、reject 或 accept_with_edits",
    );
  const current = currentMemoryRevision(snapshot);
  if ((current?.id ?? null) !== proposal.base_revision_id)
    return stale(STALE_MESSAGE);

  // The revision that takes effect (or goes to the owner).
  let target = proposal;
  let edited: MemoryRevision | undefined;
  if (input.verdict === "accept_with_edits") {
    const edits = input.edits ?? {};
    if (proposal.change === "retire")
      return illegal("作废提议不能改后通过，请直接通过或驳回");
    if (!context.revision_id) return validationFailed("缺少新版本编号");
    if (CONTENT_KEYS.every((k) => edits[k] === undefined))
      return validationFailed("改后通过须给出至少一项修改");
    const content = validateMemoryContent(
      { ...edits, sources: proposal.sources },
      contentOf(proposal),
      { sourcesRequired: false },
    );
    if (!content.ok) return content;
    const fact = factAppendOnly(entry.kind, current, content.value.body);
    if (!fact.ok) return fact;
    edited = blankRevision(snapshot, entry, content.value, {
      id: context.revision_id,
      reason: proposal.reason,
      author: by,
      now,
      edited_from: proposal.id,
    });
    target = edited;
  }
  const closedOriginal: MemoryRevision | undefined = edited
    ? {
        ...proposal,
        status: "superseded",
        ...decided,
        decision_note: `改后通过，见 r${edited.number}${note.value ? `：${note.value}` : ""}`,
      }
    : undefined;

  const delegation = ownerDelegationOf(entry, context.owner_delegations);
  if (entry.owner_confirm && !delegation) {
    const summary = ownerSummaryOf(input.owner_summary, entry, target, current);
    if (!summary.ok) return summary;
    const forwarded: MemoryRevision = {
      ...target,
      review_stage: "owner",
      owner_summary: summary.value,
      decision_note: edited ? null : note.value || null,
    };
    return {
      ok: true,
      value: {
        entry: { ...entry, updated_at: now },
        entry_is_new: false,
        inserts: edited ? [forwarded] : [],
        updates: closedOriginal ? [closedOriginal] : [forwarded],
        revision_id: forwarded.id,
        event: {
          type: "memory_proposal_reviewed",
          payload: {
            key: entry.key,
            revision: forwarded.number,
            outcome: "forwarded_to_owner",
            ...(edited ? { edited_from: proposal.number } : {}),
          },
        },
      },
    };
  }
  const confirmed: MemoryRevision = {
    ...target,
    status: "confirmed",
    ...decided,
    decision_note: edited ? null : note.value || null,
    ...(delegation ? { owner_delegation: delegation } : {}),
  };
  const applied = confirmInto(
    snapshot,
    entry,
    confirmed,
    now,
    by,
    closedOriginal ? [closedOriginal.id] : [],
  );
  return {
    ok: true,
    value: {
      entry: applied.entry,
      entry_is_new: false,
      inserts: edited ? [confirmed] : [],
      updates: [
        ...(closedOriginal ? [closedOriginal] : [confirmed]),
        ...applied.updates,
      ],
      revision_id: confirmed.id,
      event: {
        type: "memory_proposal_reviewed",
        payload: {
          key: entry.key,
          revision: confirmed.number,
          outcome: confirmed.change === "retire" ? "retired" : "confirmed",
          ...(edited ? { edited_from: proposal.number } : {}),
          ...(delegation ? { owner_delegation: delegation } : {}),
          superseded: applied.superseded,
          staled: applied.staled,
        },
      },
    },
  };
}

/** The human owner confirms or rejects any open proposal, at either stage. */
export function decideMemoryAsOwner(
  snapshot: MemorySnapshot,
  input: {
    readonly revision_id: string;
    readonly verdict: "confirm" | "reject";
    readonly note?: unknown;
  },
  context: { readonly principal: MemoryPrincipal; readonly now: string },
): Result<MemoryPlan> {
  const { principal, now } = context;
  if (principal.kind !== "owner")
    return unauthorized("只有人类所有者可以确认记忆");
  const found = findProposal(snapshot, input.revision_id);
  if (!found.ok) return found;
  const proposal = found.value;
  const entry = snapshot.entry as MemoryEntry;
  const note = noteOf(input.note);
  if (!note.ok) return note;
  const by = memoryAuthorOf(principal);
  const decided = {
    review_stage: null,
    decided_at: now,
    decided_by: by,
    decision_note: note.value || null,
  } as const;
  if (input.verdict === "reject")
    return {
      ok: true,
      value: {
        entry: { ...entry, updated_at: now },
        entry_is_new: false,
        inserts: [],
        updates: [{ ...proposal, status: "rejected", ...decided }],
        revision_id: proposal.id,
        event: {
          type: "memory_owner_decided",
          payload: {
            key: entry.key,
            revision: proposal.number,
            outcome: "rejected",
          },
        },
      },
    };
  if (input.verdict !== "confirm")
    return validationFailed("verdict 只能是 confirm 或 reject");
  const current = currentMemoryRevision(snapshot);
  if ((current?.id ?? null) !== proposal.base_revision_id)
    return stale(STALE_MESSAGE);
  const confirmed: MemoryRevision = {
    ...proposal,
    status: "confirmed",
    ...decided,
  };
  const applied = confirmInto(snapshot, entry, confirmed, now, by);
  return {
    ok: true,
    value: {
      entry: applied.entry,
      entry_is_new: false,
      inserts: [],
      updates: [confirmed, ...applied.updates],
      revision_id: proposal.id,
      event: {
        type: "memory_owner_decided",
        payload: {
          key: entry.key,
          revision: proposal.number,
          outcome: confirmed.change === "retire" ? "retired" : "confirmed",
          superseded: applied.superseded,
          staled: applied.staled,
        },
      },
    },
  };
}

/**
 * A direct edit. The owner's edit takes effect at once and turns every open
 * proposal stale. PM Office's edit takes effect too, except on an
 * `owner_confirm` entry, where it waits for the owner. The host may write
 * entries that do not need the owner (migrations). Agents only propose.
 */
export function editMemory(
  snapshot: MemorySnapshot,
  input: MemoryProposalInput & { readonly owner_summary?: unknown },
  context: {
    readonly project_id: string;
    readonly principal: MemoryPrincipal;
    readonly ids: MemoryIds;
    readonly now: string;
    /** C-882: key groups whose owner confirmation the owner delegated to PM. */
    readonly owner_delegations?: readonly string[];
  },
): Result<MemoryPlan> {
  const { principal, now, ids } = context;
  if (principal.kind === "agent")
    return unauthorized("Agent 只能提议修改记忆，不能直接编辑");
  if (input.scope !== "project" && principal.kind !== "owner")
    return unauthorized(
      input.scope === "employee"
        ? "员工笔记只能由员工本人写；PM Office 可以撤下"
        : "角色层和全局层记忆只有所有者可以修改",
    );
  if (input.change !== undefined && input.change !== "update")
    return validationFailed("直接编辑不能作废；作废请用作废操作");
  const owner = principal.kind === "owner";
  if (input.scope === "employee") {
    const note = employeeNoteShape(input, snapshot.entry);
    if (!note.ok) return note;
  }
  const resolved = entryFor(
    snapshot,
    owner ? { ...input, owner_confirm: undefined } : input,
    context.project_id,
    ids,
    now,
  );
  if (!resolved.ok) return resolved;
  let { entry } = resolved.value;
  const { isNew } = resolved.value;
  if (owner && isNew && typeof input.owner_confirm === "boolean")
    entry = { ...entry, owner_confirm: input.owner_confirm };
  if (entry.owner_confirm && principal.kind === "system")
    return unauthorized("需所有者确认的记忆只有所有者的操作能生效");
  const current = currentMemoryRevision(snapshot);
  const content = validateMemoryContent(
    input,
    current ? contentOf(current) : undefined,
    { sourcesRequired: principal.kind === "pm_office" },
  );
  if (!content.ok) return content;
  const reason = validateMemoryReason(
    input.reason,
    principal.kind === "pm_office",
  );
  if (!reason.ok) return reason;
  const fact = factAppendOnly(entry.kind, current, content.value.body);
  if (!fact.ok) return fact;
  const by = memoryAuthorOf(principal);
  const base = blankRevision(snapshot, entry, content.value, {
    id: ids.revision_id,
    reason: reason.value,
    author: by,
    now,
  });
  const delegation =
    principal.kind === "pm_office"
      ? ownerDelegationOf(entry, context.owner_delegations)
      : undefined;
  if (entry.owner_confirm && !owner && !delegation) {
    const summary = ownerSummaryOf(input.owner_summary, entry, base, current);
    if (!summary.ok) return summary;
    const pending: MemoryRevision = {
      ...base,
      review_stage: "owner",
      owner_summary: summary.value,
    };
    return {
      ok: true,
      value: {
        entry: isNew ? entry : { ...entry, updated_at: now },
        entry_is_new: isNew,
        inserts: [pending],
        updates: [],
        revision_id: pending.id,
        event: {
          type: "memory_edited",
          payload: {
            key: entry.key,
            revision: pending.number,
            outcome: "forwarded_to_owner",
            new_entry: isNew,
          },
        },
      },
    };
  }
  const confirmed: MemoryRevision = {
    ...base,
    status: "confirmed",
    decided_at: now,
    decided_by: by,
    ...(entry.owner_confirm && delegation
      ? { owner_delegation: delegation }
      : {}),
  };
  const applied = confirmInto(
    { entry, revisions: snapshot.revisions },
    entry,
    confirmed,
    now,
    by,
  );
  return {
    ok: true,
    value: {
      entry: applied.entry,
      entry_is_new: isNew,
      inserts: [confirmed],
      updates: applied.updates,
      revision_id: confirmed.id,
      event: {
        type: "memory_edited",
        payload: {
          key: entry.key,
          revision: confirmed.number,
          outcome: "confirmed",
          new_entry: isNew,
          ...(confirmed.owner_delegation
            ? { owner_delegation: confirmed.owner_delegation }
            : {}),
          superseded: applied.superseded,
          staled: applied.staled,
        },
      },
    },
  };
}

/**
 * Roll back to an earlier effective revision by writing a new confirmed one
 * that copies it. Owner only; never for `fact` entries (they only grow).
 */
export function rollbackMemory(
  snapshot: MemorySnapshot,
  input: { readonly target_revision_id: string; readonly reason?: unknown },
  context: {
    readonly principal: MemoryPrincipal;
    readonly revision_id: string;
    readonly now: string;
  },
): Result<MemoryPlan> {
  const { principal, now } = context;
  if (principal.kind !== "owner")
    return unauthorized("只有人类所有者可以回退记忆");
  const entry = snapshot.entry;
  if (!entry) return notFound("没有这条记忆");
  if (entry.status !== "active") return illegal("只有生效中的记忆可以回退");
  if (entry.kind === "fact") return illegal("fact 类记忆只追加，不能回退");
  const target = snapshot.revisions.find(
    (r) => r.id === input.target_revision_id,
  );
  if (!target) return notFound("没有这个版本");
  if (target.status !== "superseded" || !wasEffective(snapshot, target))
    return illegal("只能回退到曾经生效、现已被替换的版本");
  if (target.change === "retire") return illegal("不能回退到作废版本");
  const reason = validateMemoryReason(input.reason, false);
  if (!reason.ok) return reason;
  const by = memoryAuthorOf(principal);
  const confirmed: MemoryRevision = {
    ...blankRevision(snapshot, entry, contentOf(target), {
      id: context.revision_id,
      reason: reason.value || `回退到 r${target.number}`,
      author: by,
      now,
      rolled_back_from: target.id,
    }),
    status: "confirmed",
    decided_at: now,
    decided_by: by,
  };
  const applied = confirmInto(snapshot, entry, confirmed, now, by);
  return {
    ok: true,
    value: {
      entry: applied.entry,
      entry_is_new: false,
      inserts: [confirmed],
      updates: applied.updates,
      revision_id: confirmed.id,
      event: {
        type: "memory_rolled_back",
        payload: {
          key: entry.key,
          revision: confirmed.number,
          rolled_back_from: target.number,
          superseded: applied.superseded,
          staled: applied.staled,
        },
      },
    },
  };
}

/**
 * Retire (作废, with a reason) or restore an entry. Owner only; retiring
 * stales open proposals. No revision is written or removed.
 */
export function setMemoryRetired(
  snapshot: MemorySnapshot,
  retired: boolean,
  context: {
    readonly principal: MemoryPrincipal;
    readonly now: string;
    readonly reason?: unknown;
  },
): Result<MemoryPlan> {
  const { principal, now } = context;
  const entry = snapshot.entry;
  if (
    principal.kind !== "owner" &&
    !(retired && mayRevokeNote(entry, principal))
  )
    return unauthorized("只有人类所有者可以作废或恢复记忆");
  if (!entry) return notFound("没有这条记忆");
  const by = memoryAuthorOf(principal);
  if (retired) {
    if (entry.status === "retired") return illegal("该记忆已作废");
    if (entry.status !== "active") return illegal("尚未生效的记忆不能作废");
    const reason = validateMemoryReason(context.reason, true);
    if (!reason.ok) return reason;
    const updates = snapshot.revisions
      .filter((r) => r.status === "proposed")
      .map(
        (r): MemoryRevision => ({
          ...r,
          status: "stale",
          review_stage: null,
          decided_at: now,
          decided_by: by,
          decision_note: "记忆已作废",
        }),
      );
    return {
      ok: true,
      value: {
        entry: {
          ...entry,
          status: "retired",
          retired_reason: reason.value,
          updated_at: now,
        },
        entry_is_new: false,
        inserts: [],
        updates,
        revision_id: null,
        event: {
          type: "memory_retired",
          payload: {
            key: entry.key,
            reason: reason.value,
            staled: updates.map((r) => r.id),
          },
        },
      },
    };
  }
  if (entry.status !== "retired") return illegal("该记忆没有作废");
  return {
    ok: true,
    value: {
      entry: {
        ...entry,
        status: "active",
        retired_reason: null,
        updated_at: now,
      },
      entry_is_new: false,
      inserts: [],
      updates: [],
      revision_id: null,
      event: { type: "memory_restored", payload: { key: entry.key } },
    },
  };
}

/** Switch `owner_confirm`. Owner only. Turning it off sends owner-stage proposals back to PM. */
export function setMemoryOwnerConfirm(
  snapshot: MemorySnapshot,
  owner_confirm: boolean,
  context: { readonly principal: MemoryPrincipal; readonly now: string },
): Result<MemoryPlan> {
  const { principal, now } = context;
  if (principal.kind !== "owner")
    return unauthorized("只有人类所有者可以切换“需所有者确认”");
  const entry = snapshot.entry;
  if (!entry) return notFound("没有这条记忆");
  if (entry.scope === "employee" && owner_confirm)
    return illegal("员工笔记免审，不需要所有者确认");
  if (typeof owner_confirm !== "boolean")
    return validationFailed("owner_confirm 必须是布尔值");
  if (entry.owner_confirm === owner_confirm)
    return illegal("“需所有者确认”已是该状态");
  const updates = owner_confirm
    ? []
    : snapshot.revisions
        .filter((r) => r.status === "proposed" && r.review_stage === "owner")
        .map(
          (r): MemoryRevision => ({
            ...r,
            review_stage: "pm",
            owner_summary: null,
          }),
        );
  return {
    ok: true,
    value: {
      entry: { ...entry, owner_confirm, updated_at: now },
      entry_is_new: false,
      inserts: [],
      updates,
      revision_id: null,
      event: {
        type: "memory_owner_confirm_changed",
        payload: { key: entry.key, owner_confirm },
      },
    },
  };
}

/**
 * C-882: the owner may delegate the confirmation of `owner_confirm` entries
 * of one key group (`release` for `release/version`) to PM Office. Returns
 * the delegated group when it covers this entry; keys without a group are
 * never delegated.
 */
export function ownerDelegationOf(
  entry: MemoryEntry,
  delegations: readonly string[] | undefined,
): string | undefined {
  if (!entry.owner_confirm || !delegations?.length) return undefined;
  const at = entry.key.indexOf("/");
  const group = at > 0 ? entry.key.slice(0, at) : undefined;
  return group !== undefined && delegations.includes(group) ? group : undefined;
}

/** A PM Office confirmation recorded under a delegation that is in force. */
function delegatedConfirmation(
  entry: MemoryEntry,
  revision: MemoryRevision,
  delegations: readonly string[] | undefined,
): boolean {
  const group = ownerDelegationOf(entry, delegations);
  return (
    group !== undefined &&
    revision.owner_delegation === group &&
    revision.decided_by?.kind === "assignment"
  );
}

// ------------------------------------------------------------ employee notes

/**
 * C-883: an employee note is reference material only and never needs the
 * owner: its kind is `reference` and `owner_confirm` stays off.
 */
function employeeNoteShape(
  input: { readonly kind?: unknown; readonly owner_confirm?: unknown },
  existing: MemoryEntry | undefined,
): Result<true> {
  if (input.kind !== undefined && input.kind !== "reference")
    return validationFailed("员工笔记只能是参考类（reference），不能写成规则");
  if (input.owner_confirm === true || existing?.owner_confirm)
    return validationFailed("员工笔记免审，不能要求所有者确认");
  return { ok: true, value: true };
}

/** May this principal take down (作废) the employee note `entry`? */
function mayRevokeNote(
  entry: MemoryEntry | undefined,
  principal: MemoryPrincipal,
): boolean {
  if (entry?.scope !== "employee") return false;
  if (principal.kind === "pm_office") return true;
  return (
    principal.kind === "agent" && principal.employee_id === entry.scope_ref
  );
}

/** Characters an employee note counts against the employee's total. */
export function memoryNoteChars(content: {
  readonly summary: string;
  readonly body: string;
}): number {
  return length(content.summary) + length(content.body);
}

/** One employee's other active notes in the project (not the one written). */
export interface MemoryEmployeeNoteUsage {
  readonly entries: number;
  readonly chars: number;
}

/**
 * C-883: an employee writes (or takes down, `change: "retire"`) a note of
 * their own. No review: the new revision is confirmed at once, authored by
 * the Assignment with its employee. Notes are `reference` only, bounded by
 * `MEMORY_EMPLOYEE_NOTES_MAX` active notes and `MEMORY_EMPLOYEE_NOTES_MAX_CHARS`
 * characters per employee and project, and never override confirmed entries
 * (see `mergeMemoryLayers`).
 */
export function writeEmployeeNote(
  snapshot: MemorySnapshot,
  input: MemoryProposalInput,
  context: {
    readonly project_id: string;
    readonly principal: MemoryPrincipal;
    readonly ids: MemoryIds;
    readonly now: string;
    readonly usage: MemoryEmployeeNoteUsage;
  },
): Result<MemoryPlan> {
  const { principal, now, ids } = context;
  if (input.scope !== "employee")
    return validationFailed("员工笔记的层级必须是 employee");
  if (
    (principal.kind !== "agent" && principal.kind !== "pm_office") ||
    !principal.employee_id ||
    principal.employee_id !== input.scope_ref
  )
    return unauthorized("员工笔记只能由员工本人写");
  const change = input.change ?? "update";
  if (change === "retire") {
    if (CONTENT_KEYS.some((k) => input[k] !== undefined))
      return validationFailed("撤下笔记时不能同时修改内容");
    return setMemoryRetired(snapshot, true, {
      principal,
      now,
      reason: input.reason ?? "员工撤下自己的笔记",
    });
  }
  if (change !== "update")
    return validationFailed("change 只能是 update 或 retire");
  const shape = employeeNoteShape(input, snapshot.entry);
  if (!shape.ok) return shape;
  const resolved = entryFor(
    snapshot,
    { ...input, kind: input.kind ?? "reference", owner_confirm: undefined },
    context.project_id,
    ids,
    now,
  );
  if (!resolved.ok) return resolved;
  const { entry, isNew } = resolved.value;
  const current = currentMemoryRevision(snapshot);
  const content = validateMemoryContent(
    input,
    current ? contentOf(current) : undefined,
    { sourcesRequired: false },
  );
  if (!content.ok) return content;
  const reason = validateMemoryReason(input.reason, false);
  if (!reason.ok) return reason;
  const counted = entry.status === "active" ? 0 : 1;
  if (context.usage.entries + counted > MEMORY_EMPLOYEE_NOTES_MAX)
    return illegal(
      `每位员工在本项目最多 ${MEMORY_EMPLOYEE_NOTES_MAX} 条生效笔记；先撤下不用的笔记`,
    );
  const chars = context.usage.chars + memoryNoteChars(content.value);
  if (chars > MEMORY_EMPLOYEE_NOTES_MAX_CHARS)
    return illegal(
      `员工笔记合计最多 ${MEMORY_EMPLOYEE_NOTES_MAX_CHARS} 字（写入后为 ${chars} 字）；先精简或撤下不用的笔记`,
    );
  const by: MemoryAuthor = {
    kind: "assignment",
    assignment_id: principal.assignment_id,
    role_id: principal.role_id,
    employee_id: principal.employee_id,
  };
  const confirmed: MemoryRevision = {
    ...blankRevision(snapshot, entry, content.value, {
      id: ids.revision_id,
      reason: reason.value,
      author: by,
      now,
    }),
    status: "confirmed",
    decided_at: now,
    decided_by: by,
  };
  const applied = confirmInto(snapshot, entry, confirmed, now, by);
  return {
    ok: true,
    value: {
      entry: applied.entry,
      entry_is_new: isNew,
      inserts: [confirmed],
      updates: applied.updates,
      revision_id: confirmed.id,
      event: {
        type: "memory_edited",
        payload: {
          key: entry.key,
          revision: confirmed.number,
          outcome: "employee_note",
          new_entry: isNew,
          superseded: applied.superseded,
        },
      },
    },
  };
}

// ---------------------------------------------------------------- invariants

/**
 * Violations of the §2.3 rules for one entry, empty when it is consistent.
 * The store checks this after every write and refuses to commit otherwise.
 */
export function memoryInvariantViolations(
  snapshot: MemorySnapshot,
): readonly string[] {
  const { entry, revisions } = snapshot;
  const out: string[] = [];
  if (!entry) return revisions.length ? ["版本没有所属条目"] : [];
  const confirmed = revisions.filter((r) => r.status === "confirmed");
  if (entry.status !== "retired" && entry.retired_reason !== null)
    out.push("只有作废条目有作废原因");
  if (entry.status === "active") {
    if (confirmed.length !== 1)
      out.push(`生效条目须恰有一个 confirmed 版本（现有 ${confirmed.length}）`);
    if (confirmed[0] && confirmed[0].id !== entry.current_revision_id)
      out.push("当前版本不是 confirmed 版本");
  } else if (entry.status === "pending") {
    if (confirmed.length !== 0 || entry.current_revision_id !== null)
      out.push("未生效条目不能有 confirmed 版本");
    if (
      revisions.some(
        (r) => r.status !== "confirmed" && wasEffective(snapshot, r),
      )
    )
      out.push("未生效条目不能有曾经生效的版本");
  } else {
    if (
      confirmed.length !== 1 ||
      confirmed[0]?.id !== entry.current_revision_id
    )
      out.push("作废条目须保留恰好一个 confirmed 版本作为最后内容");
    if (!entry.retired_reason) out.push("作废条目须写明原因");
    if (revisions.some((r) => r.status === "proposed"))
      out.push("作废条目不能有待处理的提议");
  }
  if (entry.scope === "employee") {
    if (entry.kind !== "reference") out.push("员工笔记只能是参考类");
    if (entry.owner_confirm) out.push("员工笔记不需要所有者确认");
    if (revisions.some((r) => r.status === "proposed"))
      out.push("员工笔记免审，不能有待处理的提议");
  }
  const numbers = revisions.map((r) => r.number).sort((a, b) => a - b);
  if (numbers.some((n, i) => n !== i + 1)) out.push("版本号须从 1 连续递增");
  for (const r of revisions) {
    if (r.entry_id !== entry.id) out.push(`${r.id} 不属于该条目`);
    if ((r.status === "proposed") !== (r.review_stage !== null))
      out.push(`${r.id} 的处理阶段与状态不符`);
    if (r.review_stage === "owner" && !entry.owner_confirm)
      out.push(`${r.id} 等待所有者确认，但条目不需要所有者确认`);
    if (
      r.status === "proposed" &&
      r.base_revision_id !== entry.current_revision_id
    )
      out.push(`${r.id} 的基础版本已变化却仍待处理（应为 stale）`);
  }
  if (entry.kind === "fact") {
    const effective = revisions
      .filter((r) => wasEffective(snapshot, r))
      .sort((a, b) => a.number - b.number);
    for (let i = 1; i < effective.length; i++) {
      const prev = effective[i - 1] as MemoryRevision;
      const next = effective[i] as MemoryRevision;
      if (!next.body.startsWith(prev.body))
        out.push(`fact 条目 r${next.number} 没有保留 r${prev.number} 的正文`);
    }
  }
  return out;
}

/** `memoryInvariantViolations` as a Result for the store's commit check. */
export function checkMemoryInvariants(snapshot: MemorySnapshot): Result<true> {
  const violations = memoryInvariantViolations(snapshot);
  return violations.length === 0
    ? { ok: true, value: true }
    : {
        ok: false,
        error: {
          code: "invariant_violation",
          message: `记忆不变量被破坏：${violations.join("；")}`,
        },
      };
}

/**
 * Rules a single transition must keep that the resulting rows alone cannot
 * show: only legal status moves, and on an `owner_confirm` entry a revision
 * becomes confirmed only by the human owner's action.
 */
export function checkMemoryPlan(
  before: MemorySnapshot,
  plan: MemoryPlan,
  options: { readonly owner_delegations?: readonly string[] } = {},
): Result<true> {
  const previous = new Map(before.revisions.map((r) => [r.id, r]));
  const problems: string[] = [];
  for (const next of plan.updates) {
    const old = previous.get(next.id);
    if (!old) problems.push(`${next.id} 不存在`);
    else if (
      old.status !== next.status &&
      !canTransitionMemoryRevision(old.status, next.status)
    )
      problems.push(`${next.id} 不能从 ${old.status} 变为 ${next.status}`);
  }
  for (const next of [...plan.inserts, ...plan.updates]) {
    const newlyConfirmed =
      next.status === "confirmed" &&
      previous.get(next.id)?.status !== "confirmed";
    if (
      newlyConfirmed &&
      plan.entry.owner_confirm &&
      next.decided_by?.kind !== "human" &&
      !delegatedConfirmation(plan.entry, next, options.owner_delegations)
    )
      problems.push(`${next.id} 需所有者确认，只有所有者的操作能让它生效`);
    if (
      newlyConfirmed &&
      plan.entry.scope === "employee" &&
      next.decided_by?.kind !== "human" &&
      !(
        next.decided_by?.kind === "assignment" &&
        next.decided_by.employee_id === plan.entry.scope_ref
      )
    )
      problems.push(`${next.id} 是员工笔记，只有员工本人或所有者能写`);
    if (
      newlyConfirmed &&
      (plan.entry.scope === "role" || plan.entry.scope === "global") &&
      next.decided_by?.kind !== "human"
    )
      problems.push(`${next.id} 属于跨项目层，只有所有者能让它生效`);
  }
  return problems.length === 0
    ? { ok: true, value: true }
    : {
        ok: false,
        error: {
          code: "invariant_violation",
          message: `记忆状态转换不合法：${problems.join("；")}`,
        },
      };
}

/** Apply a plan to a snapshot in memory (the store does the same in SQL). */
export function applyMemoryPlan(
  snapshot: MemorySnapshot,
  plan: MemoryPlan,
): MemorySnapshot {
  const updated = new Map(plan.updates.map((r) => [r.id, r]));
  for (const r of snapshot.revisions) {
    const next = updated.get(r.id);
    if (
      next &&
      next.status !== r.status &&
      !canTransitionMemoryRevision(r.status, next.status)
    )
      throw new Error(
        `illegal memory revision transition ${r.status} → ${next.status}`,
      );
  }
  return {
    entry: plan.entry,
    revisions: [
      ...snapshot.revisions.map((r) => updated.get(r.id) ?? r),
      ...plan.inserts,
    ],
  };
}

/** Does an entry's applies_to admit this role (empty roles = every role)? */
export function memoryAppliesToRole(
  applies: MemoryAppliesTo,
  role_id: string,
): boolean {
  return applies.roles.length === 0 || applies.roles.includes(role_id);
}

// ------------------------------------------------------------ shared views

/** A memory write refused by the rules; `code` is a domain error code. */
export class MemoryError extends Error {
  readonly code: DomainError["code"];
  constructor(error: DomainError) {
    super(error.message);
    this.name = "MemoryError";
    this.code = error.code;
  }
}

export interface MemoryAsset {
  readonly id: string;
  readonly entry_id: string;
  readonly sha256: string;
  readonly size: number;
  readonly mime: string;
  readonly filename: string;
  readonly created_at: string;
  readonly created_by: MemoryAuthor;
}

export interface MemoryEventRecord {
  readonly seq: number;
  readonly type: string;
  readonly entry_id: string | null;
  readonly revision_id: string | null;
  readonly actor: MemoryAuthor;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly created_at: string;
}

/** C-882: how often Agents read (`get_memory`) or were given an entry. */
export interface MemoryUsage {
  readonly gets: number;
  readonly injections: number;
  readonly last_get_at: string | null;
  readonly last_injected_at: string | null;
}

/**
 * C-884: why a `repo:<path>@<commit>` source of the current revision waits
 * for review. `changed`: the baseline has commits touching the path since
 * the cited commit; `unknown_commit`: the cited commit is not in the
 * project repository (or the abbreviation is ambiguous); `not_on_baseline`:
 * it is, but not on the baseline branch, so nothing can be compared.
 */
export type MemoryDriftReason =
  | "changed"
  | "unknown_commit"
  | "not_on_baseline";

/** C-884: one `repo:` source of the current revision that needs review. */
export interface MemorySourceDrift {
  readonly entry_id: string;
  readonly revision_id: string;
  /** The source as written (`repo:docs/x.md@c2f8e07d`). */
  readonly source_ref: string;
  readonly path: string;
  /** The cited commit, as written (possibly abbreviated). */
  readonly commit: string;
  readonly reason: MemoryDriftReason;
  /** `changed`: the newest baseline commit touching the path. */
  readonly latest_commit: string | null;
  /** `changed`: baseline commits touching the path (capped). */
  readonly commits: number;
  readonly baseline_branch: string;
  /** The baseline head the check read. */
  readonly baseline_sha: string;
  /** When the host first found it. */
  readonly detected_at: string;
}

/** One entry as listed: its current content and how many proposals wait. */
export interface MemoryListItem {
  readonly entry: MemoryEntry;
  readonly current: MemoryRevision | null;
  readonly open_proposals: number;
  readonly owner_pending: number;
  /** C-882: usage counts; absent where the caller does not track them. */
  readonly usage?: MemoryUsage;
  /** C-884: `repo:` sources of the current revision waiting for review. */
  readonly drift?: readonly MemorySourceDrift[];
}

export interface MemoryDetail {
  readonly entry: MemoryEntry;
  readonly current: MemoryRevision | null;
  /** Every revision, newest first. */
  readonly revisions: readonly MemoryRevision[];
  readonly assets: readonly MemoryAsset[];
  /** C-882: usage counts; absent where the caller does not track them. */
  readonly usage?: MemoryUsage;
  /** C-882: the key group whose owner confirmation PM Office may give. */
  readonly owner_delegation?: string | null;
  /** C-884: `repo:` sources of the current revision waiting for review. */
  readonly drift?: readonly MemorySourceDrift[];
}

/** A write's idempotency: scope (who) + key; same request replays the result. */
export interface MemoryIdempotency {
  readonly scope: string;
  readonly key: string;
  readonly request: unknown;
}

/** New asset rows written in the same transaction as a revision listing them. */
export interface MemoryAssetInput {
  readonly sha256: string;
  readonly size: number;
  readonly mime: string;
  readonly filename: string;
}

/** Result of a write: the entry, the revision acted on and the event seq. */
export interface MemoryWriteResult {
  readonly entry: MemoryEntry;
  readonly revision: MemoryRevision | null;
  readonly event: string;
}

export interface MemoryListFilter {
  readonly statuses?: readonly MemoryEntryStatus[];
  /** `art/` lists the art group; matched against the key's start. */
  readonly key_prefix?: string;
  readonly kind?: MemoryKind;
  readonly load?: MemoryLoad;
  readonly role?: string;
  readonly capability?: string;
  readonly tag?: string;
}

export interface MemorySearchHit {
  readonly entry: MemoryEntry;
  readonly revision: MemoryRevision;
  readonly snippet: string;
}

/** Proposals waiting for the owner, oldest first, with their three lines. */
export interface MemoryOwnerQueueItem {
  readonly entry: MemoryEntry;
  readonly revision: MemoryRevision;
  readonly current: MemoryRevision | null;
}

/** Reference images only: bitmap types a browser may render inline. */
export const MEMORY_ASSET_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export const MEMORY_ASSET_MAX_BYTES = 10 * 1024 * 1024;

/** Validate an image bound to a memory entry (type, size, file name). */
export function validateMemoryAssetInput(input: {
  readonly sha256: unknown;
  readonly size: unknown;
  readonly mime: unknown;
  readonly filename: unknown;
}): Result<MemoryAssetInput> {
  if (typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256))
    return validationFailed("参考图摘要无效");
  if (
    typeof input.size !== "number" ||
    !Number.isSafeInteger(input.size) ||
    input.size <= 0 ||
    input.size > MEMORY_ASSET_MAX_BYTES
  )
    return validationFailed("参考图须为 1 字节到 10 MiB 的图片");
  const mime = typeof input.mime === "string" ? input.mime.toLowerCase() : "";
  if (!(MEMORY_ASSET_MIMES as readonly string[]).includes(mime))
    return validationFailed("参考图只能是 PNG、JPEG、WebP 或 GIF");
  const raw =
    typeof input.filename === "string"
      ? input.filename.split(/[\\/]/).pop()
      : "";
  const filename = (raw ?? "").replace(FILENAME_CONTROL, "").trim();
  if (filename.length === 0 || length(filename) > 200)
    return validationFailed("参考图文件名须为 1 到 200 个字符");
  return {
    ok: true,
    value: { sha256: input.sha256, size: input.size, mime, filename },
  };
}

/** One line of a body diff. */
export interface MemoryDiffLine {
  readonly op: "same" | "added" | "removed";
  readonly text: string;
}

/** Revision comparison for the memory page: changed fields and a line diff. */
export interface MemoryRevisionDiff {
  readonly from: number;
  readonly to: number;
  /** Content fields whose value differs (body compared line by line). */
  readonly changed: readonly (keyof MemoryContent)[];
  readonly fields: Readonly<
    Partial<Record<keyof MemoryContent, { before: unknown; after: unknown }>>
  >;
  readonly body: readonly MemoryDiffLine[];
}

const CONTENT_FIELDS: readonly (keyof MemoryContent)[] = [
  "title",
  "summary",
  "body",
  "assets",
  "applies_to",
  "load",
  "sources",
  "review_after",
];

/** Line diff (longest common subsequence); bodies are at most 8000 chars. */
export function diffMemoryLines(
  before: string,
  after: string,
): MemoryDiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (table[i] as number[])[j] =
        a[i] === b[j]
          ? ((table[i + 1] as number[])[j + 1] as number) + 1
          : Math.max(
              (table[i + 1] as number[])[j] as number,
              (table[i] as number[])[j + 1] as number,
            );
  const out: MemoryDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] as string });
      i++;
      j++;
    } else if (
      ((table[i + 1] as number[])[j] as number) >=
      ((table[i] as number[])[j + 1] as number)
    )
      out.push({ op: "removed", text: a[i++] as string });
    else out.push({ op: "added", text: b[j++] as string });
  }
  while (i < a.length) out.push({ op: "removed", text: a[i++] as string });
  while (j < b.length) out.push({ op: "added", text: b[j++] as string });
  return out;
}

export function diffMemoryRevisions(
  from: MemoryRevision,
  to: MemoryRevision,
): MemoryRevisionDiff {
  const fields: Partial<
    Record<keyof MemoryContent, { before: unknown; after: unknown }>
  > = {};
  const changed: (keyof MemoryContent)[] = [];
  for (const field of CONTENT_FIELDS) {
    if (JSON.stringify(from[field]) === JSON.stringify(to[field])) continue;
    changed.push(field);
    if (field !== "body")
      fields[field] = { before: from[field], after: to[field] };
  }
  return {
    from: from.number,
    to: to.number,
    changed,
    fields,
    body: diffMemoryLines(from.body, to.body),
  };
}
