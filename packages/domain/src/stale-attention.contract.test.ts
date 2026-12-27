import { describe, expect, test } from "vitest";
import {
  completeHumanAction,
  requestDecision,
  requestHumanAction,
} from "./commands/coordination.js";
import type { CommandState } from "./commands/core.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  now,
  ports,
  value,
} from "./commands/test-fixtures.js";
import type { Assignment, Event } from "./entities.js";
import type { Notification } from "./notification.js";
import {
  DEFAULT_STALE_ATTENTION_MS,
  staleAttentionReason,
} from "./stale-attention.js";

/** C-1095: when a `needs_attention` row no longer needs anyone. */

const io = ports();
const DAY = 24 * 60 * 60_000;
const later = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const input = (ms = 0) => ({
  now: later(ms),
  expiry_ms: DEFAULT_STALE_ATTENTION_MS,
});

const note = (patch: Partial<Notification> = {}): Notification => ({
  id: "N-1",
  project_id: human.project_id,
  event_id: "06AAAAAAAAAAAAAAAAAAAAAAAA" as Notification["event_id"],
  recipient: { kind: "assignment", assignment_id: id("assignment", 1) },
  card_id: id("card", 1),
  seq: 5,
  kind: "comment",
  status: "needs_attention",
  attempts: 3,
  created_at: now,
  updated_at: now,
  ...patch,
});

const withAssignment = (
  state: CommandState,
  n: number,
  patch: Partial<Assignment>,
): CommandState => ({
  ...state,
  assignments: state.assignments.map((a) =>
    a.id === id("assignment", n) ? ({ ...a, ...patch } as Assignment) : a,
  ),
});

describe("C-1095 stale needs_attention rows", () => {
  test("a fresh row whose recipient is active and has not read it stays", () => {
    expect(staleAttentionReason(fixture(), note(), input())).toBeUndefined();
  });

  test("only needs_attention rows are judged", () => {
    const state = withAssignment(fixture(), 1, { status: "released" });
    for (const status of [
      "pending",
      "belled",
      "delivery_failed",
      "acked",
      "resolved",
    ] as const)
      expect(
        staleAttentionReason(state, note({ status }), input(30 * DAY)),
      ).toBeUndefined();
  });

  test("a done or cancelled card closes its rows, whoever the recipient", () => {
    for (const status of ["done", "cancelled"] as const) {
      const base = fixture();
      const state = {
        ...base,
        cards: base.cards.map((c) =>
          c.id === id("card", 1) ? { ...c, status } : c,
        ),
      };
      expect(staleAttentionReason(state, note(), input())).toBe("card_closed");
      expect(
        staleAttentionReason(
          state,
          note({ recipient: { kind: "needs_you" } }),
          input(),
        ),
      ).toBe("card_closed");
    }
  });

  test("a released recipient's row is stale", () => {
    const state = withAssignment(fixture(), 1, { status: "released" });
    expect(staleAttentionReason(state, note(), input())).toBe(
      "recipient_released",
    );
  });

  test("a suspended recipient is replaced only once an active successor took over", () => {
    const suspended = withAssignment(fixture(), 1, { status: "suspended" });
    expect(staleAttentionReason(suspended, note(), input())).toBeUndefined();
    const successor = {
      ...assignment(9),
      recovery: {
        previous_assignment_id: id("assignment", 1),
        source: "main" as const,
      },
    };
    expect(
      staleAttentionReason(
        { ...suspended, assignments: [...suspended.assignments, successor] },
        note(),
        input(),
      ),
    ).toBe("recipient_replaced");
    // An active recipient keeps its row, successor or not.
    const active = fixture();
    expect(
      staleAttentionReason(
        { ...active, assignments: [...active.assignments, successor] },
        note(),
        input(),
      ),
    ).toBeUndefined();
  });

  test("a suspended standing PM is replaced by an active one in the same mode", () => {
    const base = fixture();
    const old = base.assignments.find((a) => a.id === id("assignment", 4));
    if (!old) throw new Error("missing standing PM");
    const office = { ...old, standing_mode: "office" } as Assignment;
    const next = {
      ...office,
      id: id("assignment", 12),
      status: "active",
    } as Assignment;
    const row = note({
      recipient: { kind: "assignment", assignment_id: office.id },
    });
    const state = (others: Assignment[]): CommandState => ({
      ...base,
      assignments: [
        ...base.assignments.filter((a) => a.id !== office.id),
        { ...office, status: "suspended" } as Assignment,
        ...others,
      ],
    });
    expect(staleAttentionReason(state([]), row, input())).toBeUndefined();
    expect(
      staleAttentionReason(
        state([{ ...next, standing_mode: "ops" } as Assignment]),
        row,
        input(),
      ),
    ).toBeUndefined();
    expect(staleAttentionReason(state([next]), row, input())).toBe(
      "recipient_replaced",
    );
  });

  test("the recipient's cursor past the row's seq on its stream means it was read", () => {
    const base = fixture();
    const cursor = (card_id: string, acked_seq: number) => ({
      ...base,
      cursors: [
        {
          assignment_id: id("assignment", 1),
          card_id: card_id as never,
          acked_seq,
        },
      ],
    });
    expect(
      staleAttentionReason(cursor(id("card", 1), 4), note(), input()),
    ).toBeUndefined();
    expect(
      staleAttentionReason(cursor(id("card", 1), 5), note(), input()),
    ).toBe("recipient_read");
    // Another stream's cursor says nothing about this row.
    expect(
      staleAttentionReason(cursor(id("card", 2), 50), note(), input()),
    ).toBeUndefined();
    // A project-stream row is read through the project-stream cursor.
    const { card_id: _card, ...projectRow } = note();
    expect(staleAttentionReason(cursor("", 9), projectRow, input())).toBe(
      "recipient_read",
    );
    // Another Assignment's cursor does not count.
    expect(
      staleAttentionReason(
        {
          ...base,
          cursors: [
            {
              assignment_id: id("assignment", 2),
              card_id: id("card", 1),
              acked_seq: 99,
            },
          ],
        },
        note(),
        input(),
      ),
    ).toBeUndefined();
  });

  test("an answered or withdrawn decision settles the row its request raised", () => {
    const base = fixture();
    const effect = value(
      requestDecision(
        base,
        actor(4, "pm"),
        {
          card_id: id("card", 1),
          category: "feature_detail",
          kind: "choose",
          question: "请你确认：用哪个布局",
          context: "两种布局",
          options: [
            { key: "a", description: "左", impact: "窄" },
            { key: "b", description: "右", impact: "宽" },
          ],
          recommended: "a",
          affected_cards: [],
          affected_work_items: [],
          blocking: false,
          decider: "human",
          plain_summary: { changed: "换布局", impact: "页面更宽", risk: "无" },
        },
        io,
      ),
    );
    const state = apply(base, effect);
    const event = effect.events.find((e) => e.type === "decision_requested");
    if (!event) throw new Error("missing decision event");
    const row = note({ event_id: event.id, seq: event.seq + 100 });
    expect(staleAttentionReason(state, row, input())).toBeUndefined();
    for (const status of ["snoozed", "provisional"] as const)
      expect(
        staleAttentionReason(
          {
            ...state,
            decisions: state.decisions.map((d) => ({ ...d, status })),
          },
          row,
          input(),
        ),
      ).toBeUndefined();
    for (const status of ["resolved", "withdrawn", "superseded"] as const)
      expect(
        staleAttentionReason(
          {
            ...state,
            decisions: state.decisions.map((d) => ({ ...d, status })),
          },
          row,
          input(),
        ),
      ).toBe("source_settled");
  });

  test("a completed human action settles the row; an open one or a missing event does not", () => {
    const base = fixture();
    const requested = value(
      requestHumanAction(
        base,
        human,
        {
          card_id: id("card", 1),
          instructions: "去后台点确认",
          why_human: "账号",
          expected_return: "已确认",
          blocked_work_items: [],
        },
        io,
      ),
    );
    const state = apply(base, requested);
    const event = requested.events.find(
      (e) => e.type === "human_action_requested",
    ) as Event;
    const row = note({
      event_id: event.id,
      recipient: { kind: "pm_ops" },
      seq: event.seq + 100,
    });
    expect(staleAttentionReason(state, row, input())).toBeUndefined();
    const done = apply(
      state,
      value(
        completeHumanAction(
          state,
          human,
          { human_action_id: requested.data.id, text: "已确认" },
          io,
        ),
      ),
    );
    expect(staleAttentionReason(done, row, input())).toBe("source_settled");
    // The source event is missing: not proof, so only age can retire it.
    expect(
      staleAttentionReason({ ...done, events: [] }, row, input()),
    ).toBeUndefined();
  });

  test("an otherwise valid row expires once needs_attention for the expiry time", () => {
    const state = fixture();
    expect(
      staleAttentionReason(
        state,
        note(),
        input(DEFAULT_STALE_ATTENTION_MS - 1),
      ),
    ).toBeUndefined();
    expect(
      staleAttentionReason(state, note(), input(DEFAULT_STALE_ATTENTION_MS)),
    ).toBe("expired");
    // The age counts from when the row became needs_attention.
    expect(
      staleAttentionReason(
        state,
        note({ updated_at: later(DAY) }),
        input(DEFAULT_STALE_ATTENTION_MS),
      ),
    ).toBeUndefined();
    // A missing recipient or card is not proof either: it only expires.
    expect(
      staleAttentionReason(
        { ...state, assignments: [], cards: [] },
        note(),
        input(DEFAULT_STALE_ATTENTION_MS),
      ),
    ).toBe("expired");
    expect(
      staleAttentionReason(
        { ...state, assignments: [], cards: [] },
        note(),
        input(),
      ),
    ).toBeUndefined();
  });
});
