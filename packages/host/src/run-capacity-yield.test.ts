import type { Assignment, Event, QueuedRun } from "@cardigan/domain";
import type { ReadRepositories } from "@cardigan/store";
import { expect, test } from "vitest";
import {
  earlierCapacityWaiter,
  queuedAhead,
  resourceYield,
} from "./run-capacity.js";

// C-1029 (SEN-C-886 / SEN-C-884): A-2847 gave up ios.simulator and finished
// with resource_available; the system woke it at once (R-22197) and, ranked
// by its card, it took the slot back ahead of C-884's earlier R-22174.
const at = "2032-02-01T00:00:00.000Z";
const later = (s: number) => new Date(Date.parse(at) + s * 1000).toISOString();
const entry = (
  n: number,
  created: string,
  extra: Partial<QueuedRun> & { yielded_resource?: string } = {},
): QueuedRun & { yielded_resource?: string } => ({
  project_id: "sensen",
  assignment_id: `A-${n}`,
  machine_id: "mac-mini",
  run_id: `R-${n}`,
  trigger_event_id: `E-${n}`,
  created_at: created,
  dispatch_tier: 4,
  priority: 0,
  ...extra,
});
const wake = (target: string, actor: "system" | "assignment" = "system") =>
  ({
    type: "work_item_resume_requested",
    actor: { kind: actor, project_id: "sensen" },
    payload: {
      automatic_wait: true,
      condition: { kind: "resource_available", target_id: target },
    },
  }) as unknown as Event;

test("C-1029: only a system wake on resource_available marks a Run as having given up the resource", () => {
  expect(resourceYield(wake("ios.simulator"))).toEqual({
    yielded_resource: "ios.simulator",
  });
  expect(resourceYield(wake("ios.simulator", "assignment"))).toEqual({});
  expect(
    resourceYield({
      ...wake("x"),
      payload: {
        automatic_wait: true,
        condition: { kind: "baseline_updated", target_id: "a".repeat(40) },
      },
    } as unknown as Event),
  ).toEqual({});
  expect(resourceYield(undefined)).toEqual({});
});

test("C-1029: a Run that gave up the resource queues behind every Run already waiting, whatever their tier or rank; otherwise the order is unchanged", () => {
  const earlier = entry(2846, at);
  // Higher card priority and a better tier than the earlier waiter.
  const yielded = entry(2847, later(60), {
    priority: 3,
    dispatch_tier: 3,
    yielded_resource: "ios.simulator",
  });
  expect(queuedAhead(earlier, yielded)).toBe(true);
  expect(queuedAhead(yielded, earlier)).toBe(false);
  // A Run that started waiting after the wake is ranked as before.
  const after = entry(3000, later(120));
  expect(queuedAhead(yielded, after)).toBe(true);
  expect(queuedAhead(after, yielded)).toBe(false);
  // Without the mark, rank wins (the old behaviour).
  const { yielded_resource: _, ...plain } = yielded;
  expect(queuedAhead(earlier, plain)).toBe(false);
  expect(queuedAhead(plain, earlier)).toBe(true);
  // The administrator's preferred project still comes first.
  expect(queuedAhead(yielded, earlier, "sensen")).toBe(false);
});

test("C-1029: the earlier waiter holds back the yielded Run, and is not held back by it", () => {
  const owners = [2846, 2847].map(
    (n) => ({ id: `A-${n}`, machine_id: "mac-mini" }) as unknown as Assignment,
  );
  const tx = {
    assignments: { list: () => owners },
    runs: { list: () => [] },
    work_items: { get: () => undefined },
    events: { listAfter: () => [] },
  } as unknown as ReadRepositories;
  const earlier = entry(2846, at);
  const yielded = entry(2847, later(60), {
    priority: 3,
    dispatch_tier: 3,
    yielded_resource: "ios.simulator",
  });
  const queue = [yielded, earlier];
  const slots = new Map([["ios.simulator", { limit: 1, occupied: 0 }]]);
  const keysFor = () => ["ios.simulator"];
  expect(
    earlierCapacityWaiter(tx, queue, yielded, "mac-mini", slots, at, {
      keysFor,
    })?.entry.run_id,
  ).toBe("R-2846");
  expect(
    earlierCapacityWaiter(tx, queue, earlier, "mac-mini", slots, at, {
      keysFor,
    }),
  ).toBeUndefined();
});
