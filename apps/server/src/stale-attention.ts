import {
  type Actor,
  type CommandState,
  DEFAULT_STALE_ATTENTION_MS,
  holdsResolveAttention,
  type Notification,
  type ProjectId,
  type StaleAttentionReason,
  staleAttentionReason,
} from "@cardigan/domain";
import {
  loadCommandState,
  type ResolveAttentionParams,
  type ToolContext,
  ToolError,
} from "@cardigan/mcp-server";
import {
  moveNotification,
  recordNotification,
  type Store,
  type StoreTransactionContext,
} from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";

/**
 * C-1095: one project-stream event per resolution pass; its payload names
 * every row resolved, why, and the project's needs_attention count before and
 * after, so the first pass after deployment records the backlog cleanup.
 */
export const STALE_ATTENTION_RESOLVED = "stale_attention_resolved";
/** At most this many rows per event; the rest go on the next pass. */
export const STALE_ATTENTION_BATCH = 200;

export type AttentionResolution = StaleAttentionReason | "manual";

type Resolved = {
  readonly notification_id: string;
  readonly source_event_id: string;
  readonly card_id: string | null;
  readonly recipient: string;
  readonly kind: string;
  readonly reason: AttentionResolution;
  readonly since: string;
};

const recipientLabel = (n: Notification) =>
  n.recipient.kind === "assignment"
    ? n.recipient.assignment_id
    : n.recipient.kind;

const countNeedsAttention = (store: Store, project: ProjectId) =>
  store.listNotifications({ project_id: project, status: "needs_attention" })
    .length;

function resolveRows(
  tx: StoreTransactionContext,
  store: Store,
  project: ProjectId,
  rows: readonly { readonly note: Notification; reason: AttentionResolution }[],
  at: string,
  extra: {
    readonly actor: Actor;
    readonly note?: string;
    readonly forward?: boolean;
  },
) {
  const before = countNeedsAttention(store, project);
  const resolved: Resolved[] = rows.map(({ note, reason }) => {
    moveNotification(store.database, {
      project_id: project,
      id: note.id,
      event: "resolve",
      at,
    });
    return {
      notification_id: note.id,
      source_event_id: note.event_id,
      card_id: note.card_id ?? null,
      recipient: recipientLabel(note),
      kind: note.kind,
      reason,
      since: note.updated_at,
    };
  });
  const expired = resolved.filter((r) => r.reason === "expired").length;
  const event = {
    id: tx.ids.nextEventId(),
    seq: tx.ids.nextEventSequence(project),
    type: STALE_ATTENTION_RESOLVED,
    actor: extra.actor,
    payload: {
      resolved,
      needs_attention_before: before,
      needs_attention_after: before - resolved.length,
      ...(extra.note ? { note: extra.note } : {}),
      ...(extra.forward && expired
        ? {
            forwarded_to: "pm_office",
            notice: `${expired} 条“需要关注”提醒长期无人处理，已转 PM Office 并结掉；原事件保留，需要时按编号核对。`,
          }
        : {}),
    },
    created_at: at,
  };
  tx.events.append(project, event);
  // Handed to PM Office once, on this event; the rows themselves are closed.
  if (extra.forward && expired)
    recordNotification(store.database, {
      project_id: project,
      event_id: event.id,
      seq: event.seq,
      kind: "escalation",
      at,
      recipient: { kind: "pm_office" },
    });
  return event;
}

/**
 * C-1095: resolve the project's stale `needs_attention` rows
 * (`staleAttentionReason`), recording why on one event. Rows expired after
 * `expiryMs` are handed to PM Office once, on that event. Never ACKs for an
 * Agent, never touches a row that can still ring. Returns the rows resolved.
 */
export function resolveStaleAttention(
  store: Store,
  project: ProjectId,
  at: string,
  expiryMs = DEFAULT_STALE_ATTENTION_MS,
  load: StateLoader = loadCommandState,
): number {
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= 0)
    throw new Error("Invalid stale attention expiry");
  const stale = (state: CommandState) =>
    store
      .listNotifications({ project_id: project, status: "needs_attention" })
      .flatMap((note) => {
        const reason = staleAttentionReason(state, note, {
          now: at,
          expiry_ms: expiryMs,
        });
        return reason ? [{ note, reason }] : [];
      })
      .slice(0, STALE_ATTENTION_BATCH);
  // C-907: the writer lock only when a read snapshot finds a stale row.
  if (!store.uow.read((tx) => stale(load(tx, project)).length)) return 0;
  return store.uow.run((tx) => {
    const rows = stale(load(tx, project));
    if (!rows.length) return 0;
    resolveRows(tx, store, project, rows, at, {
      actor: { kind: "system", project_id: project },
      forward: true,
    });
    return rows.length;
  });
}

export type ManualAttentionFailure =
  | { readonly code: "not_found"; readonly ids: readonly string[] }
  | {
      readonly code: "not_needs_attention";
      readonly rows: readonly { id: string; status: string }[];
    };

/**
 * C-1095: host ops or PM Office closes `needs_attention` rows it confirmed
 * need nothing, with its reason. Only `needs_attention` rows of this project:
 * a row that can still ring is the dispatcher's. Call inside the caller's
 * write transaction, after its permission check.
 */
export function resolveAttentionByHand(
  tx: StoreTransactionContext,
  store: Store,
  actor: Extract<Actor, { kind: "assignment" }>,
  input: {
    readonly notification_ids: readonly string[];
    readonly reason: string;
  },
  at: string,
):
  | { readonly ok: true; readonly event_id: string; readonly resolved: number }
  | { readonly ok: false; readonly failure: ManualAttentionFailure } {
  const project = actor.project_id;
  const ids = [...new Set(input.notification_ids)];
  const rows = store.listNotifications({ project_id: project, ids });
  const found = new Map(rows.map((n) => [n.id, n]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length)
    return { ok: false, failure: { code: "not_found", ids: missing } };
  const live = rows.filter((n) => n.status !== "needs_attention");
  if (live.length)
    return {
      ok: false,
      failure: {
        code: "not_needs_attention",
        rows: live.map((n) => ({ id: n.id, status: n.status })),
      },
    };
  const event = resolveRows(
    tx,
    store,
    project,
    ids.map((id) => ({
      note: found.get(id) as Notification,
      reason: "manual" as const,
    })),
    at,
    { actor, note: input.reason },
  );
  return { ok: true, event_id: event.id, resolved: ids.length };
}

/**
 * C-1095: the `resolve_attention` tool. The caller must still be an active
 * standing host ops or PM Office of its project, checked in the writing
 * transaction; replays of one idempotency key return the first answer.
 */
export function attentionResolver(
  store: Store,
  now: () => string = () => new Date().toISOString(),
) {
  return (context: ToolContext, params: ResolveAttentionParams) => {
    const actor = context.identity.actor;
    context.revalidateToken?.();
    const result = store.runIdempotent(
      {
        project_id: actor.project_id,
        assignment_id: actor.assignment_id,
        key: params.idempotency_key,
        request: {
          tool: "resolve_attention",
          notification_ids: params.notification_ids,
          reason: params.reason,
        },
      },
      (tx) => {
        const a = tx.assignments.get(actor.project_id, actor.assignment_id);
        if (!a || !holdsResolveAttention(a))
          throw new ToolError(
            "unauthorized",
            "Only an active host ops or PM Office may resolve notifications",
          );
        const done = resolveAttentionByHand(tx, store, actor, params, now());
        if (done.ok) return done;
        throw done.failure.code === "not_found"
          ? new ToolError("not_found", "Notifications not found", {
              notification_ids: done.failure.ids,
            })
          : new ToolError(
              "illegal_transition",
              "Only needs_attention notifications can be resolved by hand",
              { notifications: done.failure.rows },
            );
      },
    );
    if (!result.ok)
      throw new ToolError(
        result.error.code,
        result.error.message,
        result.error.details,
      );
    const { ok: _ok, ...value } = result.value.value;
    return { ...value, replayed: result.value.replayed };
  };
}
