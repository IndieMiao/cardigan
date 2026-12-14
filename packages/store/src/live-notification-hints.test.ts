import type { CardId } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  assignment,
  card,
  event,
  project_id,
  withTempStore,
} from "./test-support.js";

/**
 * C-1018: read transactions reuse the cards with live notifications while the
 * project's notifications revision stands; any notification change, and only
 * committed ones, gives a new answer.
 */
type Temp = Parameters<Parameters<typeof withTempStore>[0]>[0];

const one = "C-1" as CardId;
const two = "C-2" as CardId;

function seed(store: Temp) {
  store.uow.run((tx) => {
    tx.cards.put(project_id, card());
    tx.cards.put(project_id, card({ id: two }));
    tx.assignments.put(project_id, assignment());
    tx.events.append(project_id, event({ seq: 1, card_id: one }) as never);
    tx.events.append(
      project_id,
      event({
        seq: 1,
        card_id: two,
        id: "01J00000000000000000000099" as never,
      }) as never,
    );
  });
}

const live = (store: Temp) =>
  store.uow.read(
    (tx) => tx.hot_state_hints?.liveNotificationCards(project_id) ?? [],
  );

const note = (store: Temp, card_id: CardId) => {
  const row = store.database
    .prepare("SELECT id FROM events WHERE project_id = ? AND card_id = ?")
    .get(project_id, card_id) as { id: string };
  return store.recordNotification({
    project_id,
    event_id: row.id as never,
    recipient: { kind: "pm_office" } as never,
    card_id,
    seq: 1,
    kind: "card",
  }).notification;
};

test("C-1018: a read reuses live notification cards until a notification changes", () => {
  withTempStore((store) => {
    seed(store);
    expect(live(store)).toEqual([]);
    const first = note(store, one);
    const answer = live(store);
    expect(answer).toEqual([one]);
    // Unchanged notifications: the same answer object, no new query.
    expect(live(store)).toBe(answer);
    note(store, two);
    expect([...live(store)].sort()).toEqual([one, two]);
    // A status change (delivered, then acknowledged) is a change too.
    store.moveNotification({ project_id, id: first.id, event: "bell" });
    expect([...live(store)].sort()).toEqual([one, two]);
    store.moveNotification({ project_id, id: first.id, event: "ack" });
    expect(live(store)).toEqual([two]);
  });
});

test("C-1018: a rolled back notification never reaches a later read", () => {
  withTempStore((store) => {
    seed(store);
    expect(live(store)).toEqual([]);
    const row = store.database
      .prepare("SELECT id FROM events WHERE project_id = ? AND card_id = ?")
      .get(project_id, one) as { id: string };
    // A write transaction sees its own uncommitted notification, then rolls
    // back; its revision number is handed out again by the next write.
    expect(() =>
      store.uow.run((tx) => {
        store.database
          .prepare(`INSERT INTO notifications
            (project_id,id,event_id,recipient_kind,card_id,seq,kind,status,doc)
            VALUES (?,'N-rolled-back',?,'pm_office',?,1,'card','pending','{}')`)
          .run(project_id, row.id, one);
        expect(tx.hot_state_hints?.liveNotificationCards(project_id)).toEqual([
          one,
        ]);
        throw new Error("roll back");
      }),
    ).toThrow("roll back");
    note(store, two);
    expect(live(store)).toEqual([two]);
  });
});
