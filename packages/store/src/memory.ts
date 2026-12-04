import { createHash } from "node:crypto";
import {
  appendMemoryLedgerBody,
  checkMemoryInvariants,
  checkMemoryPlan,
  currentMemoryRevision,
  type DomainError,
  decideMemoryAsOwner,
  editMemory,
  MEMORY_RELEASE_LEDGER_KEY,
  type MemoryAsset,
  type MemoryAssetInput,
  type MemoryAuthor,
  type MemoryDetail,
  type MemoryEntry,
  type MemoryEntryStatus,
  MemoryError,
  type MemoryEventRecord,
  type MemoryIdempotency,
  type MemoryIds,
  type MemoryKind,
  type MemoryLedgerRecord,
  type MemoryListFilter,
  type MemoryListItem,
  type MemoryOwnerQueueItem,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalEdits,
  type MemoryProposalInput,
  type MemoryRevision,
  type MemorySearchHit,
  type MemorySnapshot,
  type MemoryUsage,
  type MemoryUseKind,
  type MemoryWriteResult,
  memoryAuthorOf,
  memoryLedgerContent,
  memoryLedgerKey,
  memoryLedgerLine,
  memoryLedgerSources,
  proposeMemoryChange,
  type Result,
  reviewMemoryProposal,
  rollbackMemory,
  setMemoryOwnerConfirm,
  setMemoryRetired,
  validateMemoryKey,
  validMemoryKeyGroup,
} from "@cardigan/domain";
import type { Store } from "./store.js";

/**
 * C-880: rows of the layered memory (`memory_entries`, `memory_revisions`,
 * `memory_assets`, `memory_events`). This layer only persists: every write
 * loads the entry's snapshot, asks the domain for a plan, checks the plan
 * and the resulting invariants, writes the rows and one event, all in one
 * transaction. Callers (MCP tools, Workbench routes) establish who acts.
 */
type Row = Record<string, unknown>;

function checked<T>(result: Result<T>): T {
  if (!result.ok) throw new MemoryError(result.error);
  return result.value;
}

const fail = (code: DomainError["code"], message: string): never => {
  throw new MemoryError({ code, message });
};

function entryOf(row: Row): MemoryEntry {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    scope: String(row.scope) as MemoryEntry["scope"],
    scope_ref: String(row.scope_ref),
    key: String(row.key),
    kind: String(row.kind) as MemoryKind,
    owner_confirm: Number(row.owner_confirm) === 1,
    status: String(row.status) as MemoryEntryStatus,
    retired_reason:
      row.retired_reason === null || row.retired_reason === undefined
        ? null
        : String(row.retired_reason),
    current_revision_id:
      row.current_revision_id === null ? null : String(row.current_revision_id),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function revisionOf(row: Row): MemoryRevision {
  const doc = JSON.parse(String(row.doc)) as MemoryRevision;
  return {
    ...doc,
    id: String(row.id),
    entry_id: String(row.entry_id),
    number: Number(row.number),
    status: String(row.status) as MemoryRevision["status"],
    review_stage:
      row.review_stage === null
        ? null
        : (String(row.review_stage) as "pm" | "owner"),
  };
}

function assetOf(row: Row): MemoryAsset {
  return {
    id: String(row.id),
    entry_id: String(row.entry_id),
    sha256: String(row.sha256),
    size: Number(row.size),
    mime: String(row.mime),
    filename: String(row.filename),
    created_at: String(row.created_at),
    created_by: JSON.parse(String(row.created_by)) as MemoryAuthor,
  };
}

const ENTRY_COLUMNS =
  "id, project_id, scope, scope_ref, key, kind, owner_confirm, status, retired_reason, current_revision_id, created_at, updated_at";
const REVISION_COLUMNS =
  "id, entry_id, number, status, review_stage, doc, created_at";
const ASSET_COLUMNS =
  "id, entry_id, sha256, size, mime, filename, created_at, created_by";

function requireProject(store: Store, project: string) {
  if (!store.getProject(project)) fail("not_found", "项目不存在");
}

/** C-882: key groups whose owner confirmation PM Office may give. */
function delegationsOf(store: Store, project: string): string[] {
  return (
    store.database
      .prepare(
        "SELECT key_group FROM memory_owner_delegations WHERE project_id = ? ORDER BY key_group",
      )
      .all(project) as Row[]
  ).map((row) => String(row.key_group));
}

function entryRow(
  store: Store,
  project: string,
  ref: string,
): MemoryEntry | undefined {
  const row = store.database
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM memory_entries WHERE project_id = ? AND (id = ? OR (scope = 'project' AND scope_ref = ? AND key = ?))`,
    )
    .get(project, ref, project, ref) as Row | undefined;
  return row ? entryOf(row) : undefined;
}

function revisionsOf(
  store: Store,
  project: string,
  entry_id: string,
): MemoryRevision[] {
  return (
    store.database
      .prepare(
        `SELECT ${REVISION_COLUMNS} FROM memory_revisions WHERE project_id = ? AND entry_id = ? ORDER BY number`,
      )
      .all(project, entry_id) as Row[]
  ).map(revisionOf);
}

function snapshotOf(
  store: Store,
  project: string,
  ref: string,
): MemorySnapshot {
  const entry = entryRow(store, project, ref);
  return {
    entry,
    revisions: entry ? revisionsOf(store, project, entry.id) : [],
  };
}

function assetsOf(
  store: Store,
  project: string,
  entry_id: string,
): MemoryAsset[] {
  return (
    store.database
      .prepare(
        `SELECT ${ASSET_COLUMNS} FROM memory_assets WHERE project_id = ? AND entry_id = ? ORDER BY seq`,
      )
      .all(project, entry_id) as Row[]
  ).map(assetOf);
}

function nextSeq(store: Store, table: string): number {
  const row = store.database
    .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ${table}`)
    .get() as Row;
  return Number(row.n);
}

/** Entry ids are numbered per project; nothing is ever deleted. */
function allocate(store: Store, project: string): MemoryIds {
  const row = store.database
    .prepare(
      "SELECT COUNT(*) + 1 AS n FROM memory_entries WHERE project_id = ?",
    )
    .get(project) as Row;
  return {
    entry_id: `MEM-${Number(row.n)}`,
    revision_id: `MR-${nextSeq(store, "memory_revisions")}`,
  };
}

const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );

function requestHash(request: unknown): string {
  return createHash("sha256").update(sortedJson(request)).digest("hex");
}

/** The recorded result of an earlier write with this key, if any. */
function replay<T>(
  store: Store,
  project: string,
  idempotency: MemoryIdempotency | undefined,
): { found: true; value: T } | { found: false } {
  if (!idempotency) return { found: false };
  const row = store.database
    .prepare(
      "SELECT request_hash, result FROM memory_events WHERE project_id = ? AND idempotency_scope = ? AND idempotency_key = ?",
    )
    .get(project, idempotency.scope, idempotency.key) as Row | undefined;
  if (!row) return { found: false };
  if (row.request_hash !== requestHash(idempotency.request))
    fail(
      "idempotency_conflict",
      "idempotency_key 已用于另一组参数；换一个新的 idempotency_key",
    );
  return { found: true, value: JSON.parse(String(row.result)) as T };
}

function appendEvent(
  store: Store,
  project: string,
  event: {
    readonly type: string;
    readonly entry_id: string | null;
    readonly revision_id: string | null;
    readonly actor: MemoryAuthor;
    readonly payload: Readonly<Record<string, unknown>>;
  },
  now: string,
  idempotency: MemoryIdempotency | undefined,
  result: unknown,
) {
  store.database
    .prepare(
      "INSERT INTO memory_events (project_id, type, entry_id, revision_id, actor, payload, idempotency_scope, idempotency_key, request_hash, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      project,
      event.type,
      event.entry_id,
      event.revision_id,
      JSON.stringify(event.actor),
      JSON.stringify(event.payload),
      idempotency?.scope ?? null,
      idempotency?.key ?? null,
      idempotency ? requestHash(idempotency.request) : null,
      idempotency ? JSON.stringify(result) : null,
      now,
    );
}

/** Persist a checked plan; refuses to commit when an invariant would break. */
function persist(store: Store, before: MemorySnapshot, plan: MemoryPlan) {
  checked(
    checkMemoryPlan(before, plan, {
      owner_delegations: delegationsOf(store, plan.entry.project_id),
    }),
  );
  const db = store.database;
  const e = plan.entry;
  if (plan.entry_is_new) {
    db.prepare(
      `INSERT INTO memory_entries (${ENTRY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.id,
      e.project_id,
      e.scope,
      e.scope_ref,
      e.key,
      e.kind,
      e.owner_confirm ? 1 : 0,
      e.status,
      e.retired_reason,
      e.current_revision_id,
      e.created_at,
      e.updated_at,
    );
  }
  for (const r of plan.inserts)
    db.prepare(
      `INSERT INTO memory_revisions (seq, project_id, ${REVISION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      Number(r.id.slice("MR-".length)),
      e.project_id,
      r.id,
      r.entry_id,
      r.number,
      r.status,
      r.review_stage,
      JSON.stringify(r),
      r.created_at,
    );
  for (const r of plan.updates)
    db.prepare(
      "UPDATE memory_revisions SET status = ?, review_stage = ?, doc = ? WHERE id = ?",
    ).run(r.status, r.review_stage, JSON.stringify(r), r.id);
  if (!plan.entry_is_new)
    db.prepare(
      "UPDATE memory_entries SET owner_confirm = ?, status = ?, retired_reason = ?, current_revision_id = ?, updated_at = ? WHERE project_id = ? AND id = ?",
    ).run(
      e.owner_confirm ? 1 : 0,
      e.status,
      e.retired_reason,
      e.current_revision_id,
      e.updated_at,
      e.project_id,
      e.id,
    );
  // Every asset a new revision lists must be bound to this entry.
  const bound = new Set(assetsOf(store, e.project_id, e.id).map((a) => a.id));
  for (const r of plan.inserts)
    for (const asset of r.assets)
      if (!bound.has(asset.asset_id))
        fail("validation_failed", `参考图 ${asset.asset_id} 不属于这条记忆`);
  const after = { entry: e, revisions: revisionsOf(store, e.project_id, e.id) };
  checked(checkMemoryInvariants(after));
}

function insertAssets(
  store: Store,
  project: string,
  entry_id: string,
  ids: readonly string[],
  assets: readonly MemoryAssetInput[],
  by: MemoryAuthor,
  now: string,
) {
  assets.forEach((asset, i) => {
    const id = ids[i] as string;
    store.database
      .prepare(
        `INSERT INTO memory_assets (seq, id, project_id, ${ASSET_COLUMNS.slice("id, ".length)}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(id.slice("MA-".length)),
        id,
        project,
        entry_id,
        asset.sha256,
        asset.size,
        asset.mime,
        asset.filename,
        now,
        JSON.stringify(by),
      );
  });
}

function allocateAssets(store: Store, count: number): string[] {
  const first = nextSeq(store, "memory_assets");
  return Array.from({ length: count }, (_, i) => `MA-${first + i}`);
}

function write(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  ref: string,
  idempotency: MemoryIdempotency | undefined,
  now: string,
  plan: (
    snapshot: MemorySnapshot,
    ids: MemoryIds,
  ) => {
    plan: MemoryPlan;
    assets?: { ids: string[]; inputs: readonly MemoryAssetInput[] };
  },
): MemoryWriteResult {
  requireProject(store, project);
  return store.uow.run(() => {
    const replayed = replay<MemoryWriteResult>(store, project, idempotency);
    if (replayed.found) return replayed.value;
    const before = snapshotOf(store, project, ref);
    const planned = plan(before, allocate(store, project));
    const { plan: p } = planned;
    if (p.entry.project_id !== project)
      fail("unauthorized", "身份不属于该项目");
    if (planned.assets && planned.assets.inputs.length > 0) {
      // The entry must exist before assets reference it.
      if (p.entry_is_new)
        persist(store, before, { ...p, inserts: [], updates: [] });
      insertAssets(
        store,
        project,
        p.entry.id,
        planned.assets.ids,
        planned.assets.inputs,
        memoryAuthorOf(principal),
        now,
      );
      persist(
        store,
        p.entry_is_new ? { entry: p.entry, revisions: [] } : before,
        { ...p, entry_is_new: false },
      );
    } else persist(store, before, p);
    const revision = p.revision_id
      ? (revisionsOf(store, project, p.entry.id).find(
          (r) => r.id === p.revision_id,
        ) ?? null)
      : null;
    const result: MemoryWriteResult = {
      entry: entryRow(store, project, p.entry.id) as MemoryEntry,
      revision,
      event: p.event.type,
    };
    appendEvent(
      store,
      project,
      {
        type: p.event.type,
        entry_id: p.entry.id,
        revision_id: p.revision_id,
        actor: memoryAuthorOf(principal),
        payload: p.event.payload,
      },
      now,
      idempotency,
      result,
    );
    return result;
  });
}

/** Input of a proposal or edit, addressed by key within the project layer. */
export type MemoryChangeInput = Omit<
  MemoryProposalInput,
  "scope" | "scope_ref" | "key"
> & { readonly key: unknown; readonly owner_summary?: unknown };

function proposalInput(
  project: string,
  input: MemoryChangeInput,
  extraAssets: readonly unknown[],
  current: MemoryRevision | undefined,
): MemoryProposalInput {
  const key = checked(validateMemoryKey(input.key));
  const assets =
    extraAssets.length === 0
      ? input.assets
      : [
          ...(Array.isArray(input.assets)
            ? (input.assets as unknown[])
            : input.assets === undefined
              ? (current?.assets ?? [])
              : [input.assets]),
          ...extraAssets,
        ];
  return {
    ...input,
    scope: "project",
    scope_ref: project,
    key,
    ...(assets === undefined ? {} : { assets }),
  };
}

/** An image to bind with a proposal, plus how the revision shows it. */
export type MemoryNewAsset = MemoryAssetInput & {
  readonly caption?: string | undefined;
  readonly polarity?: string | undefined;
};

/** Propose a change (any principal). New assets are bound in the same write. */
export function proposeMemory(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  input: MemoryChangeInput,
  now: string,
  options: {
    readonly idempotency?: MemoryIdempotency;
    readonly newAssets?: readonly MemoryNewAsset[];
  } = {},
): MemoryWriteResult {
  const key = checked(validateMemoryKey(input.key));
  return write(
    store,
    project,
    principal,
    key,
    options.idempotency,
    now,
    (snapshot, ids) => {
      const assetIds = allocateAssets(store, options.newAssets?.length ?? 0);
      const plan = checked(
        proposeMemoryChange(
          snapshot,
          proposalInput(
            project,
            input,
            assetIds.map((asset_id, i) => {
              const extra = options.newAssets?.[i];
              return {
                asset_id,
                ...(extra?.caption === undefined
                  ? {}
                  : { caption: extra.caption }),
                ...(extra?.polarity === undefined
                  ? {}
                  : { polarity: extra.polarity }),
              };
            }),
            currentMemoryRevision(snapshot),
          ),
          { project_id: project, principal, ids, now },
        ),
      );
      return {
        plan,
        assets: { ids: assetIds, inputs: options.newAssets ?? [] },
      };
    },
  );
}

/**
 * Edit directly (owner, PM Office, host). With `expected_revision` (C-885,
 * the memory page's `base_rev`) the edit is refused as `stale_target` unless
 * the entry's current revision number is still that one (`null`: the entry
 * has no effective revision yet), checked inside the write transaction.
 */
export function editMemoryEntry(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  input: MemoryChangeInput,
  now: string,
  options: {
    readonly idempotency?: MemoryIdempotency;
    readonly expected_revision?: number | null;
  } = {},
): MemoryWriteResult {
  const key = checked(validateMemoryKey(input.key));
  return write(
    store,
    project,
    principal,
    key,
    options.idempotency,
    now,
    (snapshot, ids) => {
      const expected = options.expected_revision;
      if (expected !== undefined) {
        const current = currentMemoryRevision(snapshot)?.number ?? null;
        if (current !== expected)
          fail(
            "stale_target",
            current === null
              ? "这条记忆已被别人创建或还没有生效的版本，请先查看最新内容"
              : `这条记忆已被别人改到 r${current}，请先查看最新版本`,
          );
      }
      return editPlan(snapshot, ids);
    },
  );
  function editPlan(snapshot: MemorySnapshot, ids: MemoryIds) {
    return {
      plan: checked(
        editMemory(
          snapshot,
          proposalInput(project, input, [], currentMemoryRevision(snapshot)),
          {
            project_id: project,
            principal,
            ids,
            now,
            owner_delegations: delegationsOf(store, project),
          },
        ),
      ),
    };
  }
}

function entryRefOfRevision(
  store: Store,
  project: string,
  revision_id: string,
): string {
  const row = store.uow.read(
    () =>
      store.database
        .prepare(
          "SELECT entry_id AS id FROM memory_revisions WHERE id = ? AND project_id = ?",
        )
        .get(revision_id, project) as Row | undefined,
  );
  if (!row) fail("not_found", "没有这条记忆提议");
  return String((row as Row).id);
}

/** PM Office accepts, rejects or accepts with edits a proposal. */
export function reviewMemory(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  input: {
    readonly revision_id: string;
    readonly verdict: "accept" | "reject" | "accept_with_edits";
    readonly note?: unknown;
    readonly owner_summary?: unknown;
    readonly edits?: MemoryProposalEdits | undefined;
  },
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryWriteResult {
  if (principal.kind !== "pm_office")
    fail("unauthorized", "只有 PM Office 可以处理记忆提议");
  const replayed = options.idempotency
    ? store.uow.read(() =>
        replay<MemoryWriteResult>(store, project, options.idempotency),
      )
    : { found: false as const };
  if (replayed.found) return replayed.value;
  const ref = entryRefOfRevision(store, project, input.revision_id);
  return write(
    store,
    project,
    principal,
    ref,
    options.idempotency,
    now,
    (s, ids) => {
      const { edits, ...rest } = input;
      return {
        plan: checked(
          reviewMemoryProposal(
            s,
            edits === undefined ? rest : { ...rest, edits },
            {
              principal,
              now,
              revision_id: ids.revision_id,
              owner_delegations: delegationsOf(store, project),
            },
          ),
        ),
      };
    },
  );
}

/** The owner confirms or rejects a proposal. */
export function decideMemory(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  input: {
    readonly revision_id: string;
    readonly verdict: "confirm" | "reject";
    readonly note?: unknown;
  },
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryWriteResult {
  const ref = entryRefOfRevision(store, project, input.revision_id);
  return write(
    store,
    project,
    principal,
    ref,
    options.idempotency,
    now,
    (s) => ({
      plan: checked(decideMemoryAsOwner(s, input, { principal, now })),
    }),
  );
}

/** The owner rolls back to an earlier revision (a new revision). */
export function rollbackMemoryEntry(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  ref: string,
  input: { readonly target_revision_id: string; readonly reason?: unknown },
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryWriteResult {
  return write(
    store,
    project,
    principal,
    ref,
    options.idempotency,
    now,
    (s, ids) => {
      if (!s.entry) fail("not_found", "没有这条记忆");
      return {
        plan: checked(
          rollbackMemory(s, input, {
            principal,
            revision_id: ids.revision_id,
            now,
          }),
        ),
      };
    },
  );
}

/** The owner retires (作废, with a reason) or restores an entry. */
export function retireMemoryEntry(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  ref: string,
  retired: boolean,
  reason: unknown,
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryWriteResult {
  return write(
    store,
    project,
    principal,
    ref,
    options.idempotency,
    now,
    (s) => {
      if (!s.entry) fail("not_found", "没有这条记忆");
      return {
        plan: checked(setMemoryRetired(s, retired, { principal, now, reason })),
      };
    },
  );
}

/** The owner switches `owner_confirm`. */
export function setMemoryEntryOwnerConfirm(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  ref: string,
  owner_confirm: boolean,
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryWriteResult {
  return write(
    store,
    project,
    principal,
    ref,
    options.idempotency,
    now,
    (s) => {
      if (!s.entry) fail("not_found", "没有这条记忆");
      return {
        plan: checked(
          setMemoryOwnerConfirm(s, owner_confirm, { principal, now }),
        ),
      };
    },
  );
}

/**
 * Bind an uploaded image to an existing entry. The bytes are already in the
 * attachment store under `sha256`; the image shows up in a revision only
 * when an edit or proposal lists it (old revisions keep their own list).
 */
export function addMemoryAsset(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  ref: string,
  asset: MemoryAssetInput,
  now: string,
  options: { readonly idempotency?: MemoryIdempotency } = {},
): MemoryAsset {
  if (principal.kind === "agent")
    fail("unauthorized", "Agent 通过提议附带参考图，不能直接上传到记忆");
  requireProject(store, project);
  return store.uow.run(() => {
    const replayed = replay<MemoryAsset>(store, project, options.idempotency);
    if (replayed.found) return replayed.value;
    const entry = entryRow(store, project, ref);
    if (!entry) return fail("not_found", "没有这条记忆");
    if (entry.status === "retired")
      fail("illegal_transition", "该记忆已作废，先恢复再上传");
    const [id] = allocateAssets(store, 1);
    const by = memoryAuthorOf(principal);
    insertAssets(store, project, entry.id, [id as string], [asset], by, now);
    const stored = assetsOf(store, project, entry.id).find((a) => a.id === id);
    appendEvent(
      store,
      project,
      {
        type: "memory_asset_uploaded",
        entry_id: entry.id,
        revision_id: null,
        actor: by,
        payload: {
          key: entry.key,
          asset_id: id,
          sha256: asset.sha256,
          size: asset.size,
          mime: asset.mime,
        },
      },
      now,
      options.idempotency,
      stored,
    );
    return stored as MemoryAsset;
  });
}

// ---------------------------------------------------------------- reads

/** Entries of the project layer with their current revision, by key. */
export function listMemory(
  store: Store,
  project: string,
  filter: MemoryListFilter = {},
): MemoryListItem[] {
  const statuses = filter.statuses ?? ["active"];
  return store.uow.read(() => {
    const entries = (
      store.database
        .prepare(
          `SELECT ${ENTRY_COLUMNS} FROM memory_entries WHERE project_id = ? AND scope = 'project' AND scope_ref = ? ORDER BY key`,
        )
        .all(project, project) as Row[]
    )
      .map(entryOf)
      .filter((e) => statuses.includes(e.status))
      .filter((e) => !filter.kind || e.kind === filter.kind)
      .filter((e) => !filter.key_prefix || e.key.startsWith(filter.key_prefix));
    const usage = usageOf(store, project);
    return entries.flatMap((entry) => {
      const revisions = revisionsOf(store, project, entry.id);
      const current =
        revisions.find((r) => r.id === entry.current_revision_id) ?? null;
      const shown = current ?? revisions.at(-1);
      if (filter.load && shown?.load !== filter.load) return [];
      const applies = shown?.applies_to;
      if (
        filter.role &&
        applies &&
        applies.roles.length > 0 &&
        !applies.roles.includes(filter.role)
      )
        return [];
      if (
        filter.capability &&
        !applies?.capabilities.includes(filter.capability)
      )
        return [];
      if (filter.tag && !applies?.tags.includes(filter.tag)) return [];
      const open = revisions.filter((r) => r.status === "proposed");
      return [
        {
          entry,
          current,
          open_proposals: open.length,
          owner_pending: open.filter((r) => r.review_stage === "owner").length,
          usage: usage.get(entry.id) ?? NO_USAGE,
        },
      ];
    });
  });
}

/** One entry by key or id with every revision (newest first) and its assets. */
export function getMemory(
  store: Store,
  project: string,
  ref: string,
): MemoryDetail | undefined {
  return store.uow.read(() => {
    const entry = entryRow(store, project, ref);
    if (!entry) return undefined;
    const revisions = revisionsOf(store, project, entry.id);
    const group = entry.key.includes("/") ? entry.key.split("/")[0] : null;
    return {
      entry,
      current:
        revisions.find((r) => r.id === entry.current_revision_id) ?? null,
      revisions: [...revisions].reverse(),
      assets: assetsOf(store, project, entry.id),
      usage: usageOf(store, project).get(entry.id) ?? NO_USAGE,
      owner_delegation:
        group && delegationsOf(store, project).includes(group) ? group : null,
    };
  });
}

/**
 * Case-insensitive search over the confirmed content of active entries
 * (key, title, summary, body, tags). Every whitespace-separated term must
 * match; title and key hits rank first.
 */
export function searchMemory(
  store: Store,
  project: string,
  query: string,
  limit = 20,
): MemorySearchHit[] {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return [];
  const hits: (MemorySearchHit & { score: number })[] = [];
  for (const item of listMemory(store, project)) {
    const r = item.current;
    if (!r) continue;
    const head = `${item.entry.key}\n${r.title}`.toLowerCase();
    const all =
      `${head}\n${r.summary}\n${r.body}\n${r.applies_to.tags.join(" ")}`.toLowerCase();
    if (!terms.every((t) => all.includes(t))) continue;
    const score = terms.filter((t) => head.includes(t)).length;
    const body = `${r.summary}\n${r.body}`;
    const at = body.toLowerCase().indexOf(terms[0] as string);
    const start = Math.max(0, at - 40);
    const snippet = [...body.slice(start)]
      .slice(0, 160)
      .join("")
      .replace(/\s+/gu, " ");
    hits.push({
      entry: item.entry,
      revision: r,
      snippet: `${start > 0 ? "…" : ""}${snippet}`,
      score,
    });
  }
  return hits
    .sort((a, b) => b.score - a.score || (a.entry.key < b.entry.key ? -1 : 1))
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);
}

/** An asset of this project, by id. */
export function getMemoryAsset(
  store: Store,
  project: string,
  id: string,
): MemoryAsset | undefined {
  return store.uow.read(() => {
    const row = store.database
      .prepare(
        `SELECT ${ASSET_COLUMNS} FROM memory_assets WHERE project_id = ? AND id = ?`,
      )
      .get(project, id) as Row | undefined;
    return row ? assetOf(row) : undefined;
  });
}

/** Every digest any memory asset references (kept by the attachment sweep). */
export function memoryAssetDigests(
  store: Pick<Store, "database">,
): Set<string> {
  return new Set(
    (
      store.database
        .prepare("SELECT DISTINCT sha256 FROM memory_assets")
        .all() as Row[]
    ).map((row) => String(row.sha256)),
  );
}

export function listMemoryOwnerQueue(
  store: Store,
  project: string,
): MemoryOwnerQueueItem[] {
  return store.uow.read(() => {
    const rows = store.database
      .prepare(
        `SELECT ${REVISION_COLUMNS} FROM memory_revisions WHERE project_id = ? AND status = 'proposed' AND review_stage = 'owner' ORDER BY seq`,
      )
      .all(project) as Row[];
    return rows.map((row) => {
      const revision = revisionOf(row);
      const entry = entryRow(store, project, revision.entry_id) as MemoryEntry;
      const current = entry.current_revision_id
        ? (revisionsOf(store, project, entry.id).find(
            (r) => r.id === entry.current_revision_id,
          ) ?? null)
        : null;
      return { entry, revision, current };
    });
  });
}

/**
 * C-885: proposals for the memory page's 待处理 view, oldest first: every
 * open one (PM Office's or the owner's turn) and those that turned stale at
 * or after `staleSince` (an ISO time), each with its entry and the entry's
 * current revision for the old/new comparison.
 */
export function listMemoryProposals(
  store: Store,
  project: string,
  staleSince: string,
): MemoryOwnerQueueItem[] {
  return store.uow.read(() => {
    const rows = store.database
      .prepare(
        `SELECT ${REVISION_COLUMNS} FROM memory_revisions WHERE project_id = ? AND status IN ('proposed', 'stale') ORDER BY seq`,
      )
      .all(project) as Row[];
    const entries = new Map<
      string,
      { entry: MemoryEntry; current: MemoryRevision | null }
    >();
    const revisions = rows
      .map(revisionOf)
      .filter(
        (r) =>
          r.status === "proposed" ||
          (r.decided_at !== null && r.decided_at >= staleSince),
      );
    return revisions.map((revision) => {
      let known = entries.get(revision.entry_id);
      if (!known) {
        const entry = entryRow(
          store,
          project,
          revision.entry_id,
        ) as MemoryEntry;
        known = {
          entry,
          current: entry.current_revision_id
            ? (revisionsOf(store, project, entry.id).find(
                (r) => r.id === entry.current_revision_id,
              ) ?? null)
            : null,
        };
        entries.set(revision.entry_id, known);
      }
      return { entry: known.entry, revision, current: known.current };
    });
  });
}

/** Memory events of a project after `since` (seq), oldest first. */
export function listMemoryEvents(
  store: Store,
  project: string,
  since = 0,
  limit = 200,
): MemoryEventRecord[] {
  return store.uow.read(() =>
    (
      store.database
        .prepare(
          "SELECT seq, type, entry_id, revision_id, actor, payload, created_at FROM memory_events WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        )
        .all(project, since, limit) as Row[]
    ).map((row) => ({
      seq: Number(row.seq),
      type: String(row.type),
      entry_id: row.entry_id === null ? null : String(row.entry_id),
      revision_id: row.revision_id === null ? null : String(row.revision_id),
      actor: JSON.parse(String(row.actor)) as MemoryAuthor,
      payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
      created_at: String(row.created_at),
    })),
  );
}

/** Last memory event seq of a project (0 when none): a cheap change token. */
export function memoryVersion(
  store: Pick<Store, "database">,
  project: string,
): number {
  const row = store.database
    .prepare(
      "SELECT COALESCE(MAX(seq), 0) AS n FROM memory_events WHERE project_id = ?",
    )
    .get(project) as Row;
  return Number(row.n);
}

// ------------------------------------------------------------ C-882 usage

const NO_USAGE: MemoryUsage = {
  gets: 0,
  injections: 0,
  last_get_at: null,
  last_injected_at: null,
};

function usageOf(store: Store, project: string): Map<string, MemoryUsage> {
  return new Map(
    (
      store.database
        .prepare(
          "SELECT entry_id, gets, injections, last_get_at, last_injected_at FROM memory_usage WHERE project_id = ?",
        )
        .all(project) as Row[]
    ).map((row) => [
      String(row.entry_id),
      {
        gets: Number(row.gets),
        injections: Number(row.injections),
        last_get_at: row.last_get_at === null ? null : String(row.last_get_at),
        last_injected_at:
          row.last_injected_at === null ? null : String(row.last_injected_at),
      },
    ]),
  );
}

/**
 * Count one use of each entry: `get` when an Agent read it with get_memory,
 * `inject` when its summary was put in front of an Agent (launch or
 * get_updates). Call inside a write transaction (`memoryUseWriter`) or via
 * `recordMemoryUse`.
 */
export function countMemoryUse(
  store: Pick<Store, "database">,
  project: string,
  entry_ids: readonly string[],
  kind: MemoryUseKind,
  now: string,
) {
  const sql =
    kind === "get"
      ? "INSERT INTO memory_usage (project_id, entry_id, gets, last_get_at) VALUES (?, ?, 1, ?) ON CONFLICT (project_id, entry_id) DO UPDATE SET gets = gets + 1, last_get_at = excluded.last_get_at"
      : "INSERT INTO memory_usage (project_id, entry_id, injections, last_injected_at) VALUES (?, ?, 1, ?) ON CONFLICT (project_id, entry_id) DO UPDATE SET injections = injections + 1, last_injected_at = excluded.last_injected_at";
  const statement = store.database.prepare(sql);
  for (const id of new Set(entry_ids)) statement.run(project, id, now);
}

/** `countMemoryUse` in its own transaction. Advisory: callers ignore failures. */
export function recordMemoryUse(
  store: Store,
  project: string,
  entry_ids: readonly string[],
  kind: MemoryUseKind,
  now: string,
) {
  if (entry_ids.length === 0) return;
  store.uow.run(() => countMemoryUse(store, project, entry_ids, kind, now));
}

// ------------------------------------------------- C-882 owner delegation

/** Key groups whose owner confirmation the owner delegated to PM Office. */
export function listMemoryOwnerDelegations(
  store: Store,
  project: string,
): string[] {
  return store.uow.read(() => delegationsOf(store, project));
}

/**
 * The owner delegates (or takes back) the confirmation of `owner_confirm`
 * entries of one key group to PM Office. Only the owner; recorded as a
 * memory event. Proposals already waiting for the owner stay with the owner.
 */
export function setMemoryOwnerDelegation(
  store: Store,
  project: string,
  principal: MemoryPrincipal,
  group: unknown,
  delegated: unknown,
  now: string,
): { readonly groups: string[] } {
  if (principal.kind !== "owner")
    fail("unauthorized", "只有人类所有者可以把确认授权给 PM");
  if (!validMemoryKeyGroup(group))
    fail(
      "validation_failed",
      "分组须为键的第一段（小写字母、数字、点、下划线或连字符）",
    );
  if (typeof delegated !== "boolean")
    fail("validation_failed", "delegated 必须是布尔值");
  requireProject(store, project);
  const name = group as string;
  return store.uow.run(() => {
    const before = delegationsOf(store, project);
    const has = before.includes(name);
    if (has === delegated) return { groups: before };
    if (delegated)
      store.database
        .prepare(
          "INSERT INTO memory_owner_delegations (project_id, key_group, updated_at) VALUES (?, ?, ?)",
        )
        .run(project, name, now);
    else
      store.database
        .prepare(
          "DELETE FROM memory_owner_delegations WHERE project_id = ? AND key_group = ?",
        )
        .run(project, name);
    appendEvent(
      store,
      project,
      {
        type: "memory_owner_delegation_changed",
        entry_id: null,
        revision_id: null,
        actor: memoryAuthorOf(principal),
        payload: { group: name, delegated },
      },
      now,
      undefined,
      null,
    );
    return { groups: delegationsOf(store, project) };
  });
}

// ------------------------------------------------------------ C-882 ledger

/** How many continuation ledgers the host looks through at most. */
const LEDGER_PARTS_MAX = 100;

export type MemoryLedgerOutcome =
  | {
      readonly appended: true;
      readonly key: string;
      readonly revision: number;
      readonly replayed: boolean;
    }
  | {
      readonly appended: false;
      readonly key: string;
      readonly reason:
        | "owner_confirm"
        | "retired"
        | "not_fact"
        | "pending"
        | "full";
    };

/**
 * Append one record to the project's fact ledger (`release/ledger`, then
 * `release/ledger-2`, … once a ledger is full), creating it on first use.
 * The host writes as `system`, so an `owner_confirm` ledger is left alone
 * (the owner keeps it by hand); a retired ledger or a key taken by another
 * kind is skipped too. Idempotent per source event: the event id is the
 * write's idempotency key, so a repeat (another pass, a restart) replays.
 */
export function appendMemoryLedger(
  store: Store,
  project: string,
  record: MemoryLedgerRecord,
  now: string,
  base = MEMORY_RELEASE_LEDGER_KEY,
): MemoryLedgerOutcome {
  requireProject(store, project);
  const principal: MemoryPrincipal = { kind: "system" };
  const idempotency: MemoryIdempotency = {
    scope: "system:ledger",
    key: record.event_id,
    request: record,
  };
  const line = memoryLedgerLine(record);
  return store.uow.run(() => {
    const replayed = replay<MemoryWriteResult>(store, project, idempotency);
    if (replayed.found)
      return {
        appended: true,
        key: replayed.value.entry.key,
        revision: replayed.value.revision?.number ?? 0,
        replayed: true,
      };
    for (let part = 1; part <= LEDGER_PARTS_MAX; part++) {
      const key = memoryLedgerKey(base, part);
      const before = snapshotOf(store, project, key);
      const entry = before.entry;
      const current = currentMemoryRevision(before);
      let plan: MemoryPlan;
      if (entry) {
        if (entry.kind !== "fact")
          return { appended: false, key, reason: "not_fact" };
        if (entry.owner_confirm)
          return { appended: false, key, reason: "owner_confirm" };
        if (entry.status === "retired")
          return { appended: false, key, reason: "retired" };
        if (!current) return { appended: false, key, reason: "pending" };
        const body = appendMemoryLedgerBody(current.body, line);
        if (body === undefined) continue;
        plan = checked(
          editMemory(
            before,
            {
              scope: "project",
              scope_ref: project,
              key,
              body,
              sources: memoryLedgerSources(record),
              reason: `系统追加：${record.source === "publication" ? `外发 ${record.version}` : `待办 ${record.human_action_id} 结项`}`,
            },
            {
              project_id: project,
              principal,
              ids: allocate(store, project),
              now,
            },
          ),
        );
      } else
        plan = checked(
          editMemory(
            before,
            {
              scope: "project",
              scope_ref: project,
              key,
              ...memoryLedgerContent(key, part, line, record),
            },
            {
              project_id: project,
              principal,
              ids: allocate(store, project),
              now,
            },
          ),
        );
      persist(store, before, plan);
      const revision =
        revisionsOf(store, project, plan.entry.id).find(
          (r) => r.id === plan.revision_id,
        ) ?? null;
      const result: MemoryWriteResult = {
        entry: entryRow(store, project, plan.entry.id) as MemoryEntry,
        revision,
        event: "memory_ledger_appended",
      };
      appendEvent(
        store,
        project,
        {
          type: "memory_ledger_appended",
          entry_id: plan.entry.id,
          revision_id: plan.revision_id,
          actor: memoryAuthorOf(principal),
          payload: {
            key,
            revision: revision?.number ?? null,
            source: record.source,
            source_event_id: record.event_id,
            entry_ref: record.entry_ref,
            new_entry: plan.entry_is_new,
          },
        },
        now,
        idempotency,
        result,
      );
      return {
        appended: true,
        key,
        revision: revision?.number ?? 0,
        replayed: false,
      };
    }
    return { appended: false, key: base, reason: "full" };
  });
}

/**
 * The storage the MCP memory tools use (structurally `MemoryToolHost` of
 * `@cardigan/mcp-server`, which depends on the domain only).
 */
export function memoryToolHost(store: Store) {
  return {
    list: (project: string, filter: MemoryListFilter) =>
      listMemory(store, project, filter),
    get: (project: string, ref: string) => getMemory(store, project, ref),
    search: (project: string, query: string, limit: number) =>
      searchMemory(store, project, query, limit),
    propose: (
      project: string,
      principal: MemoryPrincipal,
      input: Record<string, unknown>,
      now: string,
      options: {
        readonly idempotency: MemoryIdempotency;
        readonly newAssets: readonly MemoryNewAsset[];
      },
    ) =>
      proposeMemory(
        store,
        project,
        principal,
        input as MemoryChangeInput,
        now,
        options,
      ),
    review: (
      project: string,
      principal: MemoryPrincipal,
      input: {
        readonly revision_id: string;
        readonly verdict: "accept" | "reject" | "accept_with_edits";
        readonly note?: string | undefined;
        readonly owner_summary?: readonly string[] | undefined;
        readonly edits?: MemoryProposalEdits | undefined;
      },
      now: string,
      options: { readonly idempotency: MemoryIdempotency },
    ) => reviewMemory(store, project, principal, input, now, options),
    asset: (project: string, id: string) => getMemoryAsset(store, project, id),
    // C-882: a get_memory read counts toward the entry's usage.
    recordUse: (
      project: string,
      entry_ids: readonly string[],
      kind: MemoryUseKind,
      now: string,
    ) => recordMemoryUse(store, project, entry_ids, kind, now),
  };
}
