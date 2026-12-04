import {
  applyMemoryPlan,
  currentMemoryRevision,
  decideMemoryAsOwner,
  editMemory,
  type MemoryAsset,
  type MemoryDetail,
  type MemoryEventRecord,
  type MemoryListItem,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemorySnapshot,
  type MemorySourceDrift,
  type MemorySpace,
  type MemoryUsage,
  type MemoryWriteResult,
  memoryProjectConflicts,
  proposeMemoryChange,
  type Result,
  rollbackMemory,
  setMemoryOwnerConfirm,
  setMemoryRetired,
  writeEmployeeNote,
} from "@cardigan/domain";
import { ApiError } from "../api.js";
import type {
  MemoryClient,
  MemoryLayerEmployee,
  MemoryRole,
  MemorySaveInput,
} from "../memory-api.js";

/**
 * C-885: an in-memory stand-in for the C-880 memory API, for page tests and
 * screenshot fixtures. Every write goes through the same domain transitions
 * the store uses (editMemory, decideMemoryAsOwner, rollbackMemory, …), so
 * versions, stale proposals and refusals behave as on the host; no network.
 * C-883: every layer (`layer(space)` binds a client to one), employee notes
 * written by the employee (`note`), and the `layers()` overview.
 */
export interface FakeMemory extends MemoryClient {
  /** Writes in order, e.g. `save art/palette base=2`. */
  readonly calls: string[];
  /** Another writer (an Agent proposal or a second owner tab). */
  propose(
    principal: MemoryPrincipal,
    input: Omit<MemoryProposalInput, "scope" | "scope_ref">,
  ): void;
  /** A direct edit, by the owner unless another principal is given. */
  edit(
    input: Omit<MemoryProposalInput, "scope" | "scope_ref">,
    principal?: MemoryPrincipal,
    space?: MemorySpace,
  ): void;
  /** C-883: an employee writes their own note. */
  note(
    employee_id: string,
    input: Omit<MemoryProposalInput, "scope" | "scope_ref">,
  ): void;
  /** Overrides the clock of later writes. */
  at(now: string): void;
  /** C-882: usage counts of a project entry, as the host records them. */
  use(key: string, usage: MemoryUsage): void;
  /**
   * C-884: the host's drift findings for a project entry's current
   * revision (`entry_id` and `revision_id` are filled in).
   */
  drift(
    key: string,
    rows: readonly Omit<MemorySourceDrift, "entry_id" | "revision_id">[],
  ): void;
}

const PROJECT = "p-1";
const OWNER: MemoryPrincipal = { kind: "owner" };

export function fakeMemory(
  options: {
    readonly now?: string;
    readonly roles?: readonly MemoryRole[];
    readonly employees?: readonly MemoryLayerEmployee[];
    readonly assetHref?: (id: string) => string;
  } = {},
): FakeMemory {
  let now = options.now ?? "2026-01-01T00:00:00.000Z";
  const entries = new Map<string, MemorySnapshot>();
  const assets: MemoryAsset[] = [];
  const events: MemoryEventRecord[] = [];
  const calls: string[] = [];
  /** C-882: usage by slot (`scope|scope_ref|key`) and delegated key groups. */
  const usage = new Map<string, MemoryUsage>();
  const delegations = new Set<string>();
  /** C-884: drift rows by slot. */
  const drifts = new Map<string, readonly MemorySourceDrift[]>();
  const driftOf = (slotKey: string, s: MemorySnapshot) => {
    const rows = (drifts.get(slotKey) ?? []).filter(
      (d) => d.revision_id === s.entry?.current_revision_id,
    );
    return s.entry?.status === "active" && rows.length > 0
      ? { drift: rows }
      : {};
  };
  const NO_USAGE: MemoryUsage = {
    gets: 0,
    injections: 0,
    last_get_at: null,
    last_injected_at: null,
  };
  const groupOf = (key: string) =>
    key.includes("/") ? (key.split("/")[0] as string) : null;
  let entryN = 0;
  let revisionN = 0;
  let seq = 0;

  const fail = (status: number, code: string, message: string): never => {
    throw new ApiError(status, code, message);
  };
  const STATUS: Record<string, number> = {
    not_found: 404,
    validation_failed: 400,
    unauthorized: 403,
  };
  const checked = (result: Result<MemoryPlan>): MemoryPlan =>
    result.ok
      ? result.value
      : fail(
          STATUS[result.error.code] ?? 409,
          result.error.code,
          result.error.message,
        );
  const PROJECT_SPACE: MemorySpace = { scope: "project", scope_ref: PROJECT };
  /** Entries are kept per layer: `scope|scope_ref|key`. */
  const slot = (space: MemorySpace, key: string) =>
    `${space.scope}|${space.scope_ref}|${key}`;
  const snapshot = (slotKey: string): MemorySnapshot =>
    entries.get(slotKey) ?? { entry: undefined, revisions: [] };
  const ids = () => ({
    entry_id: `MEM-${entryN + 1}`,
    revision_id: `MR-${revisionN + 1}`,
  });
  const apply = (key: string, plan: MemoryPlan): MemoryWriteResult => {
    if (plan.entry_is_new) entryN += 1;
    revisionN += plan.inserts.length;
    const next = applyMemoryPlan(snapshot(key), plan);
    entries.set(key, next);
    seq += 1;
    events.push({
      seq,
      type: plan.event.type,
      entry_id: plan.entry.id,
      revision_id: plan.revision_id,
      actor: { kind: "human" },
      payload: plan.event.payload,
      created_at: now,
    });
    return {
      entry: next.entry ?? plan.entry,
      revision: next.revisions.find((r) => r.id === plan.revision_id) ?? null,
      event: plan.event.type,
    };
  };
  const input = (
    space: MemorySpace,
    key: string,
    rest: Omit<MemoryProposalInput, "scope" | "scope_ref" | "key">,
  ): MemoryProposalInput => ({
    ...rest,
    key,
    scope: space.scope,
    scope_ref: space.scope_ref,
  });
  const listOf = (space: { scope: string; scope_ref: string | null }) =>
    [...entries.values()]
      .filter(
        (s) =>
          s.entry &&
          s.entry.scope === space.scope &&
          (space.scope_ref === null || s.entry.scope_ref === space.scope_ref),
      )
      .sort((a, b) => (a.entry?.key ?? "").localeCompare(b.entry?.key ?? ""))
      .map((s): MemoryListItem => {
        const open = s.revisions.filter((r) => r.status === "proposed");
        return {
          entry: s.entry as NonNullable<MemorySnapshot["entry"]>,
          current: currentMemoryRevision(s) ?? null,
          open_proposals: open.length,
          owner_pending: open.filter((r) => r.review_stage === "owner").length,
          usage:
            usage.get(
              slot(
                s.entry as NonNullable<MemorySnapshot["entry"]>,
                s.entry?.key ?? "",
              ),
            ) ?? NO_USAGE,
          ...driftOf(
            slot(
              s.entry as NonNullable<MemorySnapshot["entry"]>,
              s.entry?.key ?? "",
            ),
            s,
          ),
        };
      });
  const keyOf = (revisionId: string) => {
    for (const [key, s] of entries)
      if (s.revisions.some((r) => r.id === revisionId)) return key;
    return fail(404, "not_found", "没有这条记忆提议");
  };
  const existing = (slotKey: string) =>
    entries.has(slotKey)
      ? snapshot(slotKey)
      : fail(404, "not_found", "没有这条记忆");
  const settle = <T>(value: T) => Promise.resolve(structuredClone(value));
  const attempt = <T>(action: () => T): Promise<T> => {
    try {
      return settle(action());
    } catch (cause) {
      return Promise.reject(cause);
    }
  };

  const bind = (space: MemorySpace): MemoryClient => {
    const at = (key: string) => slot(space, key);
    return {
      list: () =>
        settle({
          entries: listOf(space),
          version: seq,
        }),
      detail: (key) =>
        attempt((): MemoryDetail => {
          const s = existing(at(key));
          const entry = s.entry as NonNullable<MemorySnapshot["entry"]>;
          return {
            entry,
            current: currentMemoryRevision(s) ?? null,
            revisions: [...s.revisions].reverse(),
            assets: assets.filter((a) => a.entry_id === entry.id),
            usage: usage.get(at(key)) ?? NO_USAGE,
            owner_delegation:
              space.scope === "project"
                ? (() => {
                    const group = groupOf(key);
                    return group && delegations.has(group) ? group : null;
                  })()
                : null,
            ...driftOf(at(key), s),
          };
        }),
      proposals: () =>
        settle({
          proposals: [...entries.values()].flatMap((s) =>
            s.revisions
              .filter((r) => r.status === "proposed" || r.status === "stale")
              .map((revision) => ({
                entry: s.entry as NonNullable<MemorySnapshot["entry"]>,
                revision,
                current: currentMemoryRevision(s) ?? null,
                assets: assets.filter((a) => a.entry_id === s.entry?.id),
              })),
          ),
        }),
      events: (since) =>
        settle({ events: events.filter((e) => e.seq > since) }),
      save: (key, body: MemorySaveInput) =>
        attempt(() => {
          calls.push(`save ${key} base=${body.base_revision}`);
          const { base_revision, ...rest } = body;
          const current =
            currentMemoryRevision(snapshot(at(key)))?.number ?? null;
          if (current !== base_revision)
            fail(
              409,
              "stale_target",
              current === null
                ? "这条记忆已被别人创建或还没有生效的版本，请先查看最新内容"
                : `这条记忆已被别人改到 r${current}，请先查看最新版本`,
            );
          return apply(
            at(key),
            checked(
              editMemory(snapshot(at(key)), input(space, key, rest), {
                project_id: PROJECT,
                principal: OWNER,
                ids: ids(),
                now,
              }),
            ),
          );
        }),
      retire: (key, reason) =>
        attempt(() => {
          calls.push(`retire ${key}`);
          return apply(
            at(key),
            checked(
              setMemoryRetired(existing(at(key)), true, {
                principal: OWNER,
                now,
                reason,
              }),
            ),
          );
        }),
      restore: (key) =>
        attempt(() => {
          calls.push(`restore ${key}`);
          return apply(
            at(key),
            checked(
              setMemoryRetired(existing(at(key)), false, {
                principal: OWNER,
                now,
              }),
            ),
          );
        }),
      rollback: (key, revisionId) =>
        attempt(() => {
          calls.push(`rollback ${key} ${revisionId}`);
          return apply(
            at(key),
            checked(
              rollbackMemory(
                existing(at(key)),
                { target_revision_id: revisionId },
                { principal: OWNER, revision_id: ids().revision_id, now },
              ),
            ),
          );
        }),
      setOwnerConfirm: (key, value) =>
        attempt(() => {
          calls.push(`owner-confirm ${key} ${value}`);
          return apply(
            at(key),
            checked(
              setMemoryOwnerConfirm(existing(at(key)), value, {
                principal: OWNER,
                now,
              }),
            ),
          );
        }),
      decide: (revisionId, verdict) =>
        attempt(() => {
          calls.push(`${verdict} ${revisionId}`);
          const slotKey = keyOf(revisionId);
          return apply(
            slotKey,
            checked(
              decideMemoryAsOwner(
                snapshot(slotKey),
                { revision_id: revisionId, verdict },
                { principal: OWNER, now },
              ),
            ),
          );
        }),
      upload: (key, file) =>
        attempt(() => {
          calls.push(`upload ${key} ${file.filename}`);
          const entry = existing(at(key)).entry as NonNullable<
            MemorySnapshot["entry"]
          >;
          const asset: MemoryAsset = {
            id: `MA-${assets.length + 1}`,
            entry_id: entry.id,
            sha256: "0".repeat(64),
            size: Math.floor((file.base64.length * 3) / 4),
            mime: file.mime,
            filename: file.filename,
            created_at: now,
            created_by: { kind: "human" },
          };
          assets.push(asset);
          return { asset };
        }),
      assetHref:
        options.assetHref ??
        ((id) => `/api/projects/${PROJECT}/memory/assets/${id}`),
      roles: () =>
        settle(
          options.roles ?? [
            { role_id: "coder", display_name: "开发" },
            { role_id: "design_director", display_name: "设计总监" },
            { role_id: "reviewer", display_name: "代码审核" },
          ],
        ),
      setDelegation: (group, delegated) =>
        attempt(() => {
          calls.push(`delegation ${group} ${delegated}`);
          if (delegated) delegations.add(group);
          else delegations.delete(group);
          seq += 1;
          return { groups: [...delegations].sort() };
        }),
      layer: (next) => bind(next),
      layers: () =>
        settle(
          (() => {
            const employees = options.employees ?? [];
            const role = listOf({ scope: "role", scope_ref: null });
            const employee = listOf({ scope: "employee", scope_ref: null });
            const project = listOf(PROJECT_SPACE);
            const global = listOf({ scope: "global", scope_ref: "" });
            const byRef = (items: readonly MemoryListItem[]) => {
              const out = new Map<string, MemoryListItem[]>();
              for (const item of items)
                out.set(item.entry.scope_ref, [
                  ...(out.get(item.entry.scope_ref) ?? []),
                  item,
                ]);
              return out;
            };
            return {
              project,
              role,
              global,
              employee,
              employees,
              conflicts: memoryProjectConflicts({
                project,
                global,
                roles: byRef(role),
                employees: [...byRef(employee)].map(([employee_id, notes]) => ({
                  employee_id,
                  role_id:
                    employees.find((e) => e.id === employee_id)?.role_id ?? "",
                  notes,
                })),
              }),
            };
          })(),
        ),
    };
  };

  const client: FakeMemory = {
    ...bind(PROJECT_SPACE),
    calls,
    at: (value) => {
      now = value;
    },
    use: (key, value) => {
      usage.set(slot(PROJECT_SPACE, key), value);
    },
    drift: (key, rows) => {
      const slotKey = slot(PROJECT_SPACE, key);
      const entry = snapshot(slotKey).entry;
      drifts.set(
        slotKey,
        rows.map((row) => ({
          ...row,
          entry_id: entry?.id ?? "",
          revision_id: entry?.current_revision_id ?? "",
        })),
      );
    },
    propose: (principal, raw) => {
      const { key, ...rest } = raw;
      const slotKey = slot(PROJECT_SPACE, key);
      apply(
        slotKey,
        checked(
          proposeMemoryChange(
            snapshot(slotKey),
            input(PROJECT_SPACE, key, rest),
            {
              project_id: PROJECT,
              principal,
              ids: ids(),
              now,
            },
          ),
        ),
      );
    },
    edit: (raw, principal = OWNER, space = PROJECT_SPACE) => {
      const { key, ...rest } = raw;
      const slotKey = slot(space, key);
      apply(
        slotKey,
        checked(
          editMemory(snapshot(slotKey), input(space, key, rest), {
            project_id: PROJECT,
            principal,
            ids: ids(),
            now,
            owner_delegations: [...delegations],
          }),
        ),
      );
    },
    note: (employee_id, raw) => {
      const { key, ...rest } = raw;
      const space: MemorySpace = { scope: "employee", scope_ref: employee_id };
      const slotKey = slot(space, key);
      apply(
        slotKey,
        checked(
          writeEmployeeNote(snapshot(slotKey), input(space, key, rest), {
            project_id: PROJECT,
            principal: {
              kind: "agent",
              assignment_id: "A-1",
              role_id: "coder",
              employee_id,
            },
            ids: ids(),
            now,
            usage: { entries: 0, chars: 0 },
          }),
        ),
      );
    },
  };
  return client;
}

/**
 * Adds an asset row the way an upload does, for seeding entries with images
 * before they are listed by a saved revision.
 */
export async function seedAsset(
  memory: FakeMemory,
  key: string,
  filename: string,
): Promise<string> {
  const { asset } = await memory.upload(key, {
    filename,
    mime: "image/png",
    base64: "iVBORw0KGgo=",
  });
  memory.calls.length = 0;
  return asset.id;
}
