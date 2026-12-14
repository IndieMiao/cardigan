/**
 * C-1008: Needs You counts look decisions, actions and merge confirmations up
 * through per-snapshot indexes instead of scanning cards, work items,
 * deliveries, assignments and the event history once per row. Each index is
 * checked here against the previous linear code, kept verbatim as the
 * reference, on random snapshots that include duplicate ids, other projects'
 * cards and every relevant status.
 */
import { expect, test } from "vitest";
import {
  type Assignment,
  type Card,
  type Delivery,
  type Event,
  type HumanAction,
  remoteExitAction,
  requesterNotificationRecipient,
  states,
  type WorkItem,
} from "../index.js";
import type { CommandState } from "./core.js";
import { closedCardIds, openCardIds } from "./decision-followup.js";
import { mergeContext } from "./merge-context.js";
import { latestPreMergeCheckReminder } from "./pre-merge-checks.js";
import {
  assignment,
  card,
  fixture,
  id,
  now,
  subject,
} from "./test-fixtures.js";

/** Deterministic PRNG so failures are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s % n;
  };
}

// ---- Reference semantics (the code before C-1008, verbatim) ----

const idNumber = (value: string) => Number(value.replace(/\D/g, ""));
function referenceNewestById<T extends { readonly id: string }>(
  values: Iterable<T>,
): T | undefined {
  let best: T | undefined;
  let bestN = 0;
  for (const v of values) {
    const n = idNumber(v.id);
    if (best === undefined || n > bestN) {
      best = v;
      bestN = n;
    }
  }
  return best;
}
function referenceMergeContext(
  state: CommandState,
  card_id: string,
): { card: Card; target: Delivery } | string {
  const found = state.cards.find(
    (c) => c.id === card_id && c.project_id === state.project_id,
  );
  if (!found) return "not_found";
  if (found.status !== "awaiting_merge") return "illegal_transition";
  const ids = new Set<string>();
  for (const w of state.work_items) if (w.card_id === found.id) ids.add(w.id);
  const value = referenceNewestById(
    state.deliveries.filter(
      (v) =>
        v.kind === "card_completion" &&
        v.status !== "superseded" &&
        ids.has(v.work_item_id),
    ),
  );
  if (value?.status !== "accepted") return "invariant_violation";
  return { card: found, target: value };
}
function referenceRecipient(
  author: string,
  assignments: readonly Assignment[],
  options: { readonly skip_requester?: boolean } = {},
) {
  if (!author.startsWith("assignment:")) return undefined;
  const owner = assignments.find((a) => `assignment:${a.id}` === author);
  if (!options.skip_requester && owner?.status === "active")
    return { kind: "assignment", assignment_id: owner.id };
  return assignments.some(
    (a) =>
      a.status === "active" &&
      a.scope === "standing" &&
      a.role_id === "pm" &&
      a.standing_mode === "ops",
  )
    ? { kind: "pm_ops" }
    : { kind: "needs_you" };
}
function referenceRemoteExit(events: readonly Event[], action: string) {
  return events.some(
    (e) =>
      e.type === "human_action_requested" &&
      (e.payload as { human_action_id?: string }).human_action_id === action &&
      events.some(
        (intent) =>
          ["remote_worker_lost", "remote_worker_alive"].includes(intent.type) &&
          intent.id ===
            (e.payload as { host_ops_action_id?: string }).host_ops_action_id,
      ),
  );
}
function referenceReminder(
  events: readonly Event[],
  action: Pick<HumanAction, "id" | "card_id" | "status">,
) {
  if (action.status !== "open" || !action.card_id) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type !== "pre_merge_check_reminded" || e.card_id !== action.card_id)
      continue;
    const payload = e.payload as {
      label?: unknown;
      reminders?: readonly { human_action_id?: string }[];
    } | null;
    const hit = Array.isArray(payload?.reminders)
      ? payload.reminders.find((r) => r?.human_action_id === action.id)
      : undefined;
    if (hit && typeof payload?.label === "string")
      return { ...hit, label: payload.label, at: e.created_at };
  }
  return undefined;
}

// ---- Random snapshots ----

const cardStatuses = [
  "in_progress",
  "awaiting_merge",
  "done",
  "cancelled",
] as const;
const deliveryStatuses = states.delivery;

function randomState(seed: number): CommandState {
  const pick = rng(seed);
  const base = fixture();
  const cardCount = 2 + pick(8);
  const cards: Card[] = [];
  for (let i = 1; i <= cardCount; i++) {
    // Duplicate ids and other projects' cards exercise the first match.
    const n = pick(4) === 0 ? 1 + pick(i) : i;
    cards.push({
      ...card(n),
      ...(pick(6) === 0 ? { project_id: "other-project" } : {}),
      status: cardStatuses[pick(cardStatuses.length)] ?? "in_progress",
    });
  }
  const template = {
    title: "Item",
    role_id: "coder",
    required: true,
    depends_on: [],
    completion_criteria: ["passes"],
    kind: "produce" as const,
    status: "in_progress" as const,
  };
  const work_items: WorkItem[] = [];
  for (let i = 1, count = 2 + pick(12); i <= count; i++)
    work_items.push({
      ...template,
      // Duplicate work item ids on another card.
      id: id("work_item", pick(5) === 0 ? 1 + pick(i) : i),
      card_id: id("card", 1 + pick(cardCount + 1)),
    });
  const deliveries: Delivery[] = [];
  for (let d = 1, count = pick(16); d <= count; d++)
    deliveries.push({
      id: id("delivery", pick(5) === 0 ? 1 + pick(d) : d),
      work_item_id: id("work_item", 1 + pick(work_items.length + 2)),
      run_id: id("run", 1),
      kind: pick(3) === 0 ? "code" : "card_completion",
      summary: "Ready",
      subject,
      evidence: [],
      attachments: [],
      known_gaps: [],
      requested_verifiers: [],
      status: deliveryStatuses[pick(deliveryStatuses.length)] ?? "submitted",
    });
  const assignments: Assignment[] = [];
  for (let a = 1, count = 1 + pick(10); a <= count; a++) {
    const n = pick(5) === 0 ? 1 + pick(a) : a;
    const status = pick(3) === 0 ? "released" : "active";
    assignments.push(
      pick(5) === 0
        ? (() => {
            const { work_item_id: _item, ...base } = assignment(n, "pm");
            return {
              ...base,
              scope: "standing" as const,
              standing_mode:
                pick(2) === 0 ? ("ops" as const) : ("office" as const),
              status,
            };
          })()
        : { ...assignment(n), status },
    );
  }
  const events: Event[] = [];
  const event = (type: string, payload: unknown, card_id?: string) => {
    const e = {
      id: `${String(events.length + 1).padStart(26, "0")}`,
      seq: events.length + 1,
      type,
      actor: { kind: "system", project_id: base.project_id },
      payload,
      created_at: now,
      ...(card_id ? { card_id } : {}),
    } as unknown as Event;
    events.push(e);
    return e;
  };
  for (let i = 0, count = pick(20); i < count; i++) {
    const kind = pick(5);
    if (kind === 0) event("remote_worker_lost", {});
    else if (kind === 1) event("remote_worker_alive", {});
    else if (kind === 2)
      event("human_action_requested", {
        human_action_id: id("human_action", 1 + pick(4)),
        ...(events.length && pick(2) === 0
          ? { host_ops_action_id: events[pick(events.length)]?.id }
          : {}),
      });
    else if (kind === 3)
      event(
        "pre_merge_check_reminded",
        {
          ...(pick(4) === 0 ? {} : { label: `check ${i}` }),
          reminders: [{ human_action_id: id("human_action", 1 + pick(4)) }],
        },
        id("card", 1 + pick(cardCount)),
      );
    else event("comment_posted", {}, id("card", 1 + pick(cardCount)));
  }
  return { ...base, cards, work_items, deliveries, assignments, events };
}

test("C-1008: indexed merge context matches the linear lookup on every card", () => {
  let found = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const state = randomState(seed);
    for (let n = 1; n <= state.cards.length + 1; n++) {
      const card_id = id("card", n);
      const expected = referenceMergeContext(state, card_id);
      for (let again = 0; again < 2; again++) {
        let actual: { card: Card; target: Delivery } | string;
        try {
          actual = mergeContext(state, card_id);
        } catch (error) {
          actual =
            (error as { error?: { code?: string } }).error?.code ??
            String(error);
        }
        if (typeof expected === "string")
          expect(actual, `seed ${seed} ${card_id}`).toBe(expected);
        else {
          found++;
          expect(typeof actual, `seed ${seed} ${card_id}`).toBe("object");
          const value = actual as { card: Card; target: Delivery };
          // Same objects, not merely equal ones: first match semantics.
          expect(value.card).toBe(expected.card);
          expect(value.target).toBe(expected.target);
        }
      }
    }
  }
  expect(found).toBeGreaterThan(20);
});

test("C-1008: an indexed snapshot never serves a later snapshot's answer", () => {
  const state = randomState(7);
  const awaiting = state.cards.find(
    (c) => c.status === "awaiting_merge" && c.project_id === state.project_id,
  );
  const target: Card = awaiting ?? {
    ...card(1),
    status: "awaiting_merge",
  };
  const items: WorkItem[] = [
    {
      ...(state.work_items[0] as WorkItem),
      id: id("work_item", 90),
      card_id: target.id,
    },
  ];
  const completion = (n: number, status: Delivery["status"]): Delivery => ({
    id: id("delivery", n),
    work_item_id: id("work_item", 90),
    run_id: id("run", 1),
    kind: "card_completion",
    summary: "Ready",
    subject,
    evidence: [],
    attachments: [],
    known_gaps: [],
    requested_verifiers: [],
    status,
  });
  const first = {
    ...state,
    cards: [target],
    work_items: items,
    deliveries: [completion(91, "accepted")],
  };
  expect(mergeContext(first, target.id).target.id).toBe(id("delivery", 91));
  // A newer completion arrives in a new snapshot (new arrays).
  const second = {
    ...first,
    deliveries: [...first.deliveries, completion(92, "submitted")],
  };
  expect(() => mergeContext(second, target.id)).toThrow();
  expect(mergeContext(first, target.id).target.id).toBe(id("delivery", 91));
  // The same card list read for another project finds nothing.
  expect(() =>
    mergeContext({ ...first, project_id: "other-project" }, target.id),
  ).toThrow();
});

test("C-1008: indexed requester recipients match the linear lookup", () => {
  for (let seed = 1; seed <= 500; seed++) {
    const state = randomState(seed);
    const authors = [
      ...state.assignments.map((a) => `assignment:${a.id}`),
      `assignment:${id("assignment", 99)}`,
      "human",
      "system",
    ];
    for (const author of authors)
      for (const skip of [false, true]) {
        const expected = referenceRecipient(author, state.assignments, {
          skip_requester: skip,
        });
        expect(
          requesterNotificationRecipient(
            author as Parameters<typeof requesterNotificationRecipient>[0],
            state.assignments,
            { skip_requester: skip },
          ),
          `seed ${seed} ${author} ${skip}`,
        ).toEqual(expected);
      }
  }
});

test("C-1008: open and closed card ids match `cards.some` on every id", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const { cards } = randomState(seed);
    for (let n = 1; n <= cards.length + 1; n++) {
      const card_id = id("card", n);
      expect(closedCardIds(cards).has(card_id), `seed ${seed}`).toBe(
        cards.some(
          (c) => c.id === card_id && ["done", "cancelled"].includes(c.status),
        ),
      );
      expect(openCardIds(cards).has(card_id), `seed ${seed}`).toBe(
        cards.some(
          (c) => c.id === card_id && !["done", "cancelled"].includes(c.status),
        ),
      );
    }
  }
});

test("C-1008: indexed remote exit actions and pre-merge reminders match the history scans", () => {
  let exits = 0;
  let reminders = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const state = randomState(seed);
    for (let n = 1; n <= 5; n++) {
      const action = id("human_action", n);
      const expected = referenceRemoteExit(state.events, action);
      if (expected) exits++;
      expect(remoteExitAction(state, action), `seed ${seed}`).toBe(expected);
      for (let c = 1; c <= state.cards.length; c++)
        for (const status of ["open", "done"] as const) {
          const h = { id: action, card_id: id("card", c), status };
          const want = referenceReminder(state.events, h);
          if (want) reminders++;
          expect(
            latestPreMergeCheckReminder(state.events, h),
            `seed ${seed}`,
          ).toEqual(want);
        }
    }
  }
  expect(exits).toBeGreaterThan(10);
  expect(reminders).toBeGreaterThan(10);
});
