import { afterEach, beforeEach, expect, test } from "vitest";
import { m3Fixture } from "../test-support/m3-acceptance.js";
import { runSystemRules } from "./system-rules.js";

let f: ReturnType<typeof m3Fixture>;
beforeEach(() => {
  f = m3Fixture();
});
afterEach(() => f.close());

test("C-1021: system rules settle work items left open on a card closed earlier, once, keeping its records", async () => {
  f.start(f.coder);
  await f.delivery();
  // Legacy data: the card closed while its items were never settled.
  f.store.uow.run((tx) => {
    tx.cards.put(f.id, { ...f.card, status: "done", resolution: "done" });
    tx.work_items.put(f.id, { ...f.produce, status: "accepted" });
    tx.work_items.put(f.id, { ...f.verify, status: "in_progress" });
  });
  const before = f.state();
  const open = before.work_items.filter(
    (w) =>
      w.card_id === f.card.id &&
      !["accepted", "passed", "cancelled"].includes(w.status),
  );
  expect(open.map((w) => w.id)).toContain(f.verify.id);

  runSystemRules(f.store, f.id, f.clock);
  const after = f.state();
  const items = after.work_items.filter((w) => w.card_id === f.card.id);
  expect(items.find((w) => w.id === f.produce.id)?.status).toBe("accepted");
  for (const w of open)
    expect(items.find((v) => v.id === w.id)?.status).toBe("cancelled");
  const closed = after.events.filter(
    (e) => e.type === "card_work_items_closed",
  );
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({
    card_id: f.card.id,
    actor: { kind: "system" },
    payload: { card_status: "done" },
  });
  expect(
    after.timeline.find(
      (t) => t.card_id === f.card.id && t.event_seq === closed[0]?.seq,
    ),
  ).toMatchObject({ type: "system", author: "system" });
  expect(after.deliveries).toEqual(before.deliveries);
  expect(after.reviews).toEqual(before.reviews);
  expect(after.cards.find((c) => c.id === f.card.id)?.status).toBe("done");

  runSystemRules(f.store, f.id, f.clock);
  expect(
    f.state().events.filter((e) => e.type === "card_work_items_closed"),
  ).toHaveLength(1);
});
