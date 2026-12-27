import {
  type Assignment,
  type CardId,
  createHostOpsAssignment,
  DEFAULT_STALE_ATTENTION_MS,
  HOST_OPS_ROLE_TOOLS,
  type Notification,
} from "@cardigan/domain";
import type { ToolContext } from "@cardigan/mcp-server";
import { moveNotification, recordNotification } from "@cardigan/store";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { Dispatcher } from "./dispatch.js";
import {
  attentionResolver,
  resolveStaleAttention,
  STALE_ATTENTION_RESOLVED,
} from "./stale-attention.js";

const DAY = 24 * 60 * 60_000;
let f: ReturnType<typeof dispatchFixture>;

beforeEach(() => {
  f = dispatchFixture();
});
afterEach(() => f.close());

/** An event on the card (or project) stream with one row for `recipient`. */
function row(
  recipient: Notification["recipient"],
  card?: CardId,
  status: "needs_attention" | "pending" | "belled" = "needs_attention",
  payload: Record<string, unknown> = {},
  type = "comment_posted",
) {
  return f.store.uow.run((tx) => {
    const event = {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project, card),
      ...(card ? { card_id: card } : {}),
      type,
      actor: { kind: "system" as const, project_id: f.project },
      payload,
      created_at: f.clock.now(),
    };
    tx.events.append(f.project, event);
    const { notification } = recordNotification(f.store.database, {
      project_id: f.project,
      event_id: event.id,
      ...(card ? { card_id: card } : {}),
      seq: event.seq,
      kind: "comment",
      at: f.clock.now(),
      recipient,
    });
    if (status === "pending") return notification;
    return moveNotification(f.store.database, {
      project_id: f.project,
      id: notification.id,
      event: status === "belled" ? "bell" : "needs_attention",
      at: f.clock.now(),
    });
  });
}

const statusOf = (id: string) =>
  f.store.listNotifications({ project_id: f.project, ids: [id] })[0]?.status;
const resolvedEvents = () =>
  f.state().events.filter((e) => e.type === STALE_ATTENTION_RESOLVED);
const officeRows = () =>
  f.store
    .listNotifications({ project_id: f.project })
    .filter((n) => n.recipient.kind === "pm_office");
const sweep = () => resolveStaleAttention(f.store, f.project, f.clock.now());
const to = (a: Assignment): Notification["recipient"] => ({
  kind: "assignment",
  assignment_id: a.id,
});

function standing(mode: "office" | "ops"): Assignment {
  return f.store.uow.run((tx) => {
    const a = {
      id: tx.ids.next(f.project, "assignment"),
      scope: "standing",
      role_id: "pm",
      role_version: 1,
      status: "active",
      runtime_state: "idle",
      machine_id: "local",
      runtime_ref: null,
      session_ref: null,
      mcp_token_id: `token-${mode}`,
      standing_mode: mode,
      created_at: f.clock.now(),
    } as unknown as Assignment;
    tx.assignments.put(f.project, a);
    return a;
  });
}

describe("C-1095 stale needs_attention sweep", () => {
  test("resolves rows nobody needs, records why, and leaves the rest", () => {
    const open = f.create();
    const closed = f.create();
    const released = f.create();
    f.store.uow.run((tx) => {
      const card = tx.cards.get(f.project, closed.card.id);
      if (card) tx.cards.put(f.project, { ...card, status: "cancelled" });
      tx.assignments.put(f.project, {
        ...released.assignment,
        status: "released",
      });
    });
    const keep = row(to(open.assignment), open.card.id);
    const onClosed = row({ kind: "needs_you" }, closed.card.id);
    const toReleased = row(to(released.assignment), released.card.id);
    const read = row(to(open.assignment), open.card.id);
    // The recipient read past the second row only.
    f.store.uow.run((tx) =>
      tx.cursors.put(f.project, {
        assignment_id: open.assignment.id,
        card_id: open.card.id,
        acked_seq: read.seq,
      }),
    );
    const later = row(to(open.assignment), open.card.id);
    // Rows that can still ring are never touched, whatever their card.
    const live = row({ kind: "pm_ops" }, closed.card.id, "pending");
    const belled = row(to(released.assignment), released.card.id, "belled");

    expect(sweep()).toBe(4);
    expect(statusOf(onClosed.id)).toBe("resolved");
    expect(statusOf(toReleased.id)).toBe("resolved");
    expect(statusOf(keep.id)).toBe("resolved");
    expect(statusOf(read.id)).toBe("resolved");
    expect(statusOf(later.id)).toBe("needs_attention");
    expect(statusOf(live.id)).toBe("pending");
    expect(statusOf(belled.id)).toBe("belled");
    const [event] = resolvedEvents();
    expect(event?.card_id).toBeUndefined();
    expect(event?.payload).toEqual({
      resolved: expect.arrayContaining([
        expect.objectContaining({
          notification_id: onClosed.id,
          source_event_id: onClosed.event_id,
          card_id: closed.card.id,
          recipient: "needs_you",
          reason: "card_closed",
        }),
        expect.objectContaining({
          notification_id: toReleased.id,
          recipient: released.assignment.id,
          reason: "recipient_released",
        }),
        expect.objectContaining({
          notification_id: keep.id,
          reason: "recipient_read",
        }),
        expect.objectContaining({
          notification_id: read.id,
          reason: "recipient_read",
        }),
      ]),
      needs_attention_before: 5,
      needs_attention_after: 1,
    });
    // Nothing expired: nobody is notified, and no ACK cursor moved.
    expect(officeRows()).toEqual([]);
    expect(
      f.store.uow.read((tx) =>
        tx.cursors.get(f.project, {
          assignment_id: open.assignment.id,
          card_id: open.card.id,
        }),
      )?.acked_seq,
    ).toBe(read.seq);
    // A second pass finds nothing and writes nothing.
    expect(sweep()).toBe(0);
    expect(resolvedEvents()).toHaveLength(1);
  });

  test("answered decisions and settled human actions retire their rows", () => {
    const { card, assignment } = f.create();
    const decided = row(
      to(assignment),
      card.id,
      "needs_attention",
      { decision_id: "Q-1" },
      "decision_requested",
    );
    f.store.uow.run((tx) =>
      tx.decisions.put(f.project, {
        id: "Q-1",
        card_id: card.id,
        status: "resolved",
      } as never),
    );
    expect(sweep()).toBe(1);
    expect(statusOf(decided.id)).toBe("resolved");
    expect(resolvedEvents()[0]?.payload).toMatchObject({
      resolved: [{ notification_id: decided.id, reason: "source_settled" }],
    });
  });

  test("rows still unhandled after the expiry go to PM Office once, then close", () => {
    const office = standing("office");
    const { card, assignment } = f.create();
    const old = row(to(assignment), card.id);
    const project = row({ kind: "pm_ops" });
    f.advance(DAY);
    const fresh = row(to(assignment), card.id);
    f.advance(DEFAULT_STALE_ATTENTION_MS - DAY - 1);
    expect(sweep()).toBe(0);
    f.advance(1);
    expect(sweep()).toBe(2);
    expect(statusOf(old.id)).toBe("resolved");
    expect(statusOf(project.id)).toBe("resolved");
    expect(statusOf(fresh.id)).toBe("needs_attention");
    const [event] = resolvedEvents();
    expect(event?.payload).toMatchObject({
      resolved: expect.arrayContaining([
        expect.objectContaining({ notification_id: old.id, reason: "expired" }),
        expect.objectContaining({
          notification_id: project.id,
          card_id: null,
          reason: "expired",
        }),
      ]),
      forwarded_to: "pm_office",
      needs_attention_before: 3,
      needs_attention_after: 1,
    });
    // One bell for PM Office on the one event, whatever the row count.
    expect(officeRows().map((n) => n.event_id)).toEqual([event?.id]);
    expect(officeRows()[0]?.status).toBe("pending");
    expect(office.standing_mode).toBe("office");
    f.advance(DAY);
    expect(sweep()).toBe(1);
    expect(officeRows()).toHaveLength(2);
  });

  test("the dispatcher sweeps each pass and leaves instant pushes alone", async () => {
    const { card, assignment } = f.create();
    const stale = row(to(assignment), card.id);
    // An instant push to host ops (C-1093: dispatch stall, inactivity, bell
    // escalation): pending, so it still rings.
    const push = row(
      { kind: "pm_ops" },
      card.id,
      "pending",
      {},
      "run_inactive",
    );
    f.advance(DEFAULT_STALE_ATTENTION_MS);
    const dispatcher = new Dispatcher({
      store: f.store,
      runtime: {} as never,
      clock: f.clock,
      staleAttentionMs: DEFAULT_STALE_ATTENTION_MS,
    } as never);
    try {
      await dispatcher.tick();
    } finally {
      await dispatcher.close();
    }
    expect(statusOf(stale.id)).toBe("resolved");
    expect(statusOf(push.id)).not.toBe("resolved");
  });
});

describe("C-1095 resolve_attention", () => {
  const context = (a: Assignment) =>
    ({
      identity: {
        actor: {
          kind: "assignment",
          project_id: f.project,
          assignment_id: a.id,
          role_id: a.role_id,
          role_version: a.role_version,
          allowed_tools: [],
          capabilities: [],
        },
      },
    }) as unknown as ToolContext;
  const resolve = (a: Assignment, ids: string[], key = "k-1") =>
    attentionResolver(f.store, () => f.clock.now())(context(a), {
      notification_ids: ids,
      reason: "确认无需处理：旧会话的评论",
      idempotency_key: key,
    });
  const hostOps = () => {
    f.store.uow.run((tx) =>
      tx.roles.put(f.project, {
        role_id: "host_ops",
        role_version: 1,
        allowed_tools: HOST_OPS_ROLE_TOOLS,
        capabilities: [],
      }),
    );
    return f.apply((s, a, p) => createHostOpsAssignment(s, a, {}, p))
      .assignment;
  };

  test("host ops and PM Office close needs_attention rows with their reason", () => {
    const { card, assignment } = f.create();
    const a = row(to(assignment), card.id);
    const b = row(to(assignment), card.id);
    const ops = hostOps();
    expect(resolve(ops, [a.id, a.id])).toEqual({
      event_id: expect.any(String),
      resolved: 1,
      replayed: false,
    });
    expect(statusOf(a.id)).toBe("resolved");
    const [event] = resolvedEvents();
    expect(event?.actor).toMatchObject({
      kind: "assignment",
      assignment_id: ops.id,
    });
    expect(event?.payload).toMatchObject({
      resolved: [{ notification_id: a.id, reason: "manual" }],
      note: "确认无需处理：旧会话的评论",
    });
    expect(officeRows()).toEqual([]);
    // Same key, same request: the first answer again, nothing new written.
    expect(resolve(ops, [a.id, a.id])).toMatchObject({ replayed: true });
    expect(resolvedEvents()).toHaveLength(1);
    expect(resolve(standing("office"), [b.id])).toMatchObject({ resolved: 1 });
    expect(statusOf(b.id)).toBe("resolved");
  });

  test("PM Ops, work-item roles and released host ops are refused", () => {
    const { card, assignment } = f.create();
    const a = row(to(assignment), card.id);
    expect(() => resolve(standing("ops"), [a.id])).toThrow(
      /Only an active host ops or PM Office/u,
    );
    expect(() => resolve(assignment, [a.id], "k-2")).toThrow(
      /Only an active host ops or PM Office/u,
    );
    const ops = hostOps();
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, { ...ops, status: "released" }),
    );
    expect(() => resolve(ops, [a.id], "k-3")).toThrow(
      /Only an active host ops or PM Office/u,
    );
    expect(statusOf(a.id)).toBe("needs_attention");
    expect(resolvedEvents()).toEqual([]);
  });

  test("rows that can still ring, or are missing, are refused as a whole", () => {
    const { card, assignment } = f.create();
    const a = row(to(assignment), card.id);
    const live = row(to(assignment), card.id, "pending");
    const ops = hostOps();
    expect(() => resolve(ops, [a.id, live.id])).toThrow(
      /Only needs_attention notifications/u,
    );
    expect(() => resolve(ops, [a.id, "ntf_missing"], "k-2")).toThrow(
      /not found/u,
    );
    expect(statusOf(a.id)).toBe("needs_attention");
    expect(statusOf(live.id)).toBe("pending");
    expect(resolvedEvents()).toEqual([]);
  });
});
