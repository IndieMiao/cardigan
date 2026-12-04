import {
  applyMemoryPlan,
  currentMemoryRevision,
  decideMemoryAsOwner,
  editMemory,
  type MemoryAsset,
  type MemoryDetail,
  type MemoryEventRecord,
  type MemoryPlan,
  type MemoryPrincipal,
  type MemoryProposalInput,
  type MemorySnapshot,
  type MemoryUsage,
  type MemoryWriteResult,
  proposeMemoryChange,
  type Result,
  rollbackMemory,
  setMemoryOwnerConfirm,
  setMemoryRetired,
} from "@cardigan/domain";
import { ApiError } from "../api.js";
import type {
  MemoryClient,
  MemoryRole,
  MemorySaveInput,
} from "../memory-api.js";

/**
 * C-885: an in-memory stand-in for the C-880 memory API, for page tests and
 * screenshot fixtures. Every write goes through the same domain transitions
 * the store uses (editMemory, decideMemoryAsOwner, rollbackMemory, …), so
 * versions, stale proposals and refusals behave as on the host; no network.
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
  ): void;
  /** Overrides the clock of later writes. */
  at(now: string): void;
  /** C-882: usage counts of an entry, as the host records them. */
  use(key: string, usage: MemoryUsage): void;
}

const PROJECT = "p-1";
const OWNER: MemoryPrincipal = { kind: "owner" };

export function fakeMemory(
  options: {
    readonly now?: string;
    readonly roles?: readonly MemoryRole[];
    readonly assetHref?: (id: string) => string;
  } = {},
): FakeMemory {
  let now = options.now ?? "2026-01-01T00:00:00.000Z";
  const entries = new Map<string, MemorySnapshot>();
  const assets: MemoryAsset[] = [];
  const events: MemoryEventRecord[] = [];
  const calls: string[] = [];
  const usage = new Map<string, MemoryUsage>();
  const delegations = new Set<string>();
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
  const snapshot = (key: string): MemorySnapshot =>
    entries.get(key) ?? { entry: undefined, revisions: [] };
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
    key: string,
    rest: Omit<MemoryProposalInput, "scope" | "scope_ref" | "key">,
  ): MemoryProposalInput => ({
    ...rest,
    key,
    scope: "project",
    scope_ref: PROJECT,
  });
  const keyOf = (revisionId: string) => {
    for (const [key, s] of entries)
      if (s.revisions.some((r) => r.id === revisionId)) return key;
    return fail(404, "not_found", "没有这条记忆提议");
  };
  const existing = (key: string) =>
    entries.has(key) ? snapshot(key) : fail(404, "not_found", "没有这条记忆");
  const settle = <T>(value: T) => Promise.resolve(structuredClone(value));
  const attempt = <T>(action: () => T): Promise<T> => {
    try {
      return settle(action());
    } catch (cause) {
      return Promise.reject(cause);
    }
  };

  const client: FakeMemory = {
    calls,
    at: (value) => {
      now = value;
    },
    use: (key, value) => {
      usage.set(key, value);
    },
    setDelegation: (group, delegated) =>
      attempt(() => {
        calls.push(`delegation ${group} ${delegated}`);
        if (delegated) delegations.add(group);
        else delegations.delete(group);
        seq += 1;
        return { groups: [...delegations].sort() };
      }),
    propose: (principal, raw) => {
      const { key, ...rest } = raw;
      apply(
        key,
        checked(
          proposeMemoryChange(snapshot(key), input(key, rest), {
            project_id: PROJECT,
            principal,
            ids: ids(),
            now,
          }),
        ),
      );
    },
    edit: (raw, principal = OWNER) => {
      const { key, ...rest } = raw;
      apply(
        key,
        checked(
          editMemory(snapshot(key), input(key, rest), {
            project_id: PROJECT,
            principal,
            ids: ids(),
            now,
            owner_delegations: [...delegations],
          }),
        ),
      );
    },
    list: () =>
      settle({
        entries: [...entries.values()]
          .filter((s) => s.entry)
          .sort((a, b) =>
            (a.entry?.key ?? "").localeCompare(b.entry?.key ?? ""),
          )
          .map((s) => {
            const open = s.revisions.filter((r) => r.status === "proposed");
            return {
              entry: s.entry as NonNullable<MemorySnapshot["entry"]>,
              current: currentMemoryRevision(s) ?? null,
              open_proposals: open.length,
              owner_pending: open.filter((r) => r.review_stage === "owner")
                .length,
              usage: usage.get(s.entry?.key ?? "") ?? NO_USAGE,
            };
          }),
        version: seq,
      }),
    detail: (key) =>
      attempt((): MemoryDetail => {
        const s = existing(key);
        const entry = s.entry as NonNullable<MemorySnapshot["entry"]>;
        return {
          entry,
          current: currentMemoryRevision(s) ?? null,
          revisions: [...s.revisions].reverse(),
          assets: assets.filter((a) => a.entry_id === entry.id),
          usage: usage.get(key) ?? NO_USAGE,
          owner_delegation: (() => {
            const group = groupOf(key);
            return group && delegations.has(group) ? group : null;
          })(),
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
    events: (since) => settle({ events: events.filter((e) => e.seq > since) }),
    save: (key, body: MemorySaveInput) =>
      attempt(() => {
        calls.push(`save ${key} base=${body.base_revision}`);
        const { base_revision, ...rest } = body;
        const current = currentMemoryRevision(snapshot(key))?.number ?? null;
        if (current !== base_revision)
          fail(
            409,
            "stale_target",
            current === null
              ? "这条记忆已被别人创建或还没有生效的版本，请先查看最新内容"
              : `这条记忆已被别人改到 r${current}，请先查看最新版本`,
          );
        return apply(
          key,
          checked(
            editMemory(snapshot(key), input(key, rest), {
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
          key,
          checked(
            setMemoryRetired(existing(key), true, {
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
          key,
          checked(
            setMemoryRetired(existing(key), false, { principal: OWNER, now }),
          ),
        );
      }),
    rollback: (key, revisionId) =>
      attempt(() => {
        calls.push(`rollback ${key} ${revisionId}`);
        return apply(
          key,
          checked(
            rollbackMemory(
              existing(key),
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
          key,
          checked(
            setMemoryOwnerConfirm(existing(key), value, {
              principal: OWNER,
              now,
            }),
          ),
        );
      }),
    decide: (revisionId, verdict) =>
      attempt(() => {
        calls.push(`${verdict} ${revisionId}`);
        const key = keyOf(revisionId);
        return apply(
          key,
          checked(
            decideMemoryAsOwner(
              snapshot(key),
              { revision_id: revisionId, verdict },
              { principal: OWNER, now },
            ),
          ),
        );
      }),
    upload: (key, file) =>
      attempt(() => {
        calls.push(`upload ${key} ${file.filename}`);
        const entry = existing(key).entry as NonNullable<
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
