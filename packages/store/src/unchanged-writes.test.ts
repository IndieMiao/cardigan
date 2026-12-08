import { expect, test } from "vitest";
import type { Store } from "./store.js";
import {
  assignment,
  card,
  project_id,
  withTempStore,
  workItem,
} from "./test-support.js";

const versions = (store: Store) =>
  store.database
    .prepare(
      "SELECT project_id, collection, version FROM command_versions ORDER BY project_id, collection",
    )
    .all();
const rows = (store: Store) =>
  store.database
    .prepare(
      "SELECT project_id, collection, entity_key, version FROM command_rows ORDER BY project_id, collection, entity_key",
    )
    .all();

test("C-907: re-putting identical entities leaves versions, the change feed and the row alone", () => {
  withTempStore((store) => {
    store.createProject({ id: project_id });
    const seed = () =>
      store.uow.run((tx) => {
        tx.cards.put(project_id, card());
        tx.work_items.put(project_id, workItem());
        tx.assignments.put(project_id, assignment());
      });
    seed();
    const before = { versions: versions(store), rows: rows(store) };
    const changes = store.database.prepare("SELECT total_changes() AS n");
    const total = Number(changes.get()?.n);
    seed();
    expect(Number(changes.get()?.n)).toBe(total);
    expect({ versions: versions(store), rows: rows(store) }).toEqual(before);
  });
});

test("C-907: a real change still advances only its own collection and row", () => {
  withTempStore((store) => {
    store.createProject({ id: project_id });
    store.uow.run((tx) => {
      tx.cards.put(project_id, card());
      tx.work_items.put(project_id, workItem());
    });
    const before = new Map(
      versions(store).map((r) => [`${r.project_id}/${r.collection}`, r]),
    );
    store.uow.run((tx) => {
      tx.cards.put(project_id, card({ title: "Renamed" }));
      tx.work_items.put(project_id, workItem());
    });
    const after = new Map(
      versions(store).map((r) => [`${r.project_id}/${r.collection}`, r]),
    );
    const moved = [...after]
      .filter(([k, r]) => before.get(k)?.version !== r.version)
      .map(([k]) => k);
    expect(moved).toEqual([`${project_id}/cards`]);
    expect(
      store.uow.read((tx) => tx.cards.get(project_id, card().id))?.title,
    ).toBe("Renamed");
  });
});
