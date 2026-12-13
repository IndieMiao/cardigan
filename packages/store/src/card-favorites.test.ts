import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardId } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  cardFavorite,
  favoritedCardIds,
  listCardFavorites,
  migrate,
  type Store,
  Store as StoreClass,
  setCardFavorite,
} from "./index.js";
import {
  card,
  migrationsThrough,
  project_id,
  withTempStore,
} from "./test-support.js";

const OWNER = "M-1";
const OTHER_MEMBER = "M-2";

function seed(store: Store) {
  store.createProject({ id: project_id });
  store.createProject({ id: "p-other" });
  store.uow.run((tx) => {
    for (const id of ["C-1", "C-2", "C-3"])
      tx.cards.put(project_id, card({ id: id as CardId }));
    tx.cards.put("p-other" as typeof project_id, {
      ...card({ id: "C-1" as CardId }),
      project_id: "p-other" as typeof project_id,
    });
  });
  store.database
    .prepare("INSERT INTO members (id, role, status, doc) VALUES (?, ?, ?, ?)")
    .run(
      OTHER_MEMBER,
      "observer",
      "active",
      JSON.stringify({ id: OTHER_MEMBER, role: "observer", status: "active" }),
    );
}

const favoritesVersion = (store: Store, project = project_id) =>
  Number(
    store.database
      .prepare(
        "SELECT version FROM command_versions WHERE project_id = ? AND collection = 'card_favorites'",
      )
      .get(project)?.version ?? 0,
  );

const set = (
  store: Store,
  member: string,
  card_id: string,
  favorited: boolean,
  at: string,
  project: string = project_id,
) =>
  store.uow.run(() =>
    setCardFavorite(
      store.database,
      { member_id: member, project_id: project, card_id },
      favorited,
      at,
    ),
  );

test("C-982: the migration adds card favorites to a populated database and repeats safely", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-favorites-upgrade-"));
  const store = StoreClass.open({
    dataDir,
    migrationsDir: migrationsThrough(dataDir, 1796160000000),
  });
  try {
    const db = store.database;
    store.createProject({ id: project_id });
    store.uow.run((tx) => tx.cards.put(project_id, card()));
    const cards = db.prepare("SELECT * FROM cards");
    const before = cards.all();
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name LIKE 'card_favorites%'",
        )
        .all(),
    ).toEqual([]);
    expect(migrate(db)).toContainEqual({
      version: 1797171783364,
      name: "card_favorites",
    });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name LIKE 'card_favorites%' ORDER BY name",
        )
        .all()
        .map((row) => row.name),
    ).toEqual([
      "card_favorites",
      "card_favorites_by_time",
      "card_favorites_delete",
      "card_favorites_insert",
      "card_favorites_update",
    ]);
    expect(cards.all()).toEqual(before);
    expect(listCardFavorites(db, OWNER, project_id)).toEqual([]);
    expect(migrate(db)).toEqual([]);
    // The upgraded database takes favorites right away.
    expect(set(store, OWNER, "C-1", true, "2026-01-02T00:00:00.000Z")).toEqual({
      card_id: "C-1",
      favorited: true,
      favorited_at: "2026-01-02T00:00:00.000Z",
    });
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("C-982: favorite and unfavorite are idempotent and only a real change advances the version", () => {
  withTempStore((store) => {
    seed(store);
    const db = store.database;
    const agentState = store.uow.read(() => store.commandVersion(project_id));
    const eventCount = () =>
      Number(db.prepare("SELECT count(*) AS n FROM events").get()?.n);
    const events = eventCount();
    const first = set(store, OWNER, "C-1", true, "2026-01-01T00:00:01.000Z");
    expect(first).toEqual({
      card_id: "C-1",
      favorited: true,
      favorited_at: "2026-01-01T00:00:01.000Z",
    });
    expect(favoritesVersion(store)).toBe(1);
    // Again, later: same answer, original time kept, nothing written.
    expect(set(store, OWNER, "C-1", true, "2026-01-01T00:00:09.000Z")).toEqual(
      first,
    );
    expect(favoritesVersion(store)).toBe(1);

    const off = { card_id: "C-1", favorited: false, favorited_at: null };
    expect(set(store, OWNER, "C-1", false, "2026-01-01T00:00:10.000Z")).toEqual(
      off,
    );
    expect(favoritesVersion(store)).toBe(2);
    expect(set(store, OWNER, "C-1", false, "2026-01-01T00:00:11.000Z")).toEqual(
      off,
    );
    expect(set(store, OWNER, "C-2", false, "2026-01-01T00:00:11.000Z")).toEqual(
      { ...off, card_id: "C-2" },
    );
    expect(favoritesVersion(store)).toBe(2);
    expect(
      cardFavorite(db, { member_id: OWNER, project_id, card_id: "C-1" }),
    ).toEqual(off);

    // The Agent-facing command state version never moves for favorites, and
    // no event or timeline entry was written.
    expect(store.uow.read(() => store.commandVersion(project_id))).toBe(
      agentState,
    );
    expect(eventCount()).toBe(events);
    expect(
      Number(db.prepare("SELECT count(*) AS n FROM timeline").get()?.n),
    ).toBe(0);
  });
});

test("C-982: favorites are kept per member and per project, newest first", () => {
  withTempStore((store) => {
    seed(store);
    const db = store.database;
    set(store, OWNER, "C-1", true, "2026-01-01T00:00:01.000Z");
    set(store, OWNER, "C-3", true, "2026-01-01T00:00:02.000Z");
    set(store, OWNER, "C-2", true, "2026-01-01T00:00:03.000Z");
    set(store, OTHER_MEMBER, "C-1", true, "2026-01-01T00:00:04.000Z");
    set(store, OWNER, "C-1", true, "2026-01-01T00:00:05.000Z", "p-other");

    expect(listCardFavorites(db, OWNER, project_id)).toEqual([
      { card_id: "C-2", favorited_at: "2026-01-01T00:00:03.000Z" },
      { card_id: "C-3", favorited_at: "2026-01-01T00:00:02.000Z" },
      { card_id: "C-1", favorited_at: "2026-01-01T00:00:01.000Z" },
    ]);
    expect(listCardFavorites(db, OTHER_MEMBER, project_id)).toEqual([
      { card_id: "C-1", favorited_at: "2026-01-01T00:00:04.000Z" },
    ]);
    expect(listCardFavorites(db, OWNER, "p-other")).toEqual([
      { card_id: "C-1", favorited_at: "2026-01-01T00:00:05.000Z" },
    ]);
    expect(favoritesVersion(store, "p-other")).toBe(1);

    // One member's unfavorite leaves the other's.
    set(store, OTHER_MEMBER, "C-1", false, "2026-01-01T00:00:06.000Z");
    expect(
      [...favoritedCardIds(db, OWNER, project_id, ["C-1", "C-2"])].sort(),
    ).toEqual(["C-1", "C-2"]);
    expect([...favoritedCardIds(db, OTHER_MEMBER, project_id)]).toEqual([]);
    expect([...favoritedCardIds(db, undefined, project_id)]).toEqual([]);

    // Unfavorite and favorite again: the new time puts it first.
    set(store, OWNER, "C-1", false, "2026-01-01T00:00:07.000Z");
    set(store, OWNER, "C-1", true, "2026-01-01T00:00:08.000Z");
    expect(listCardFavorites(db, OWNER, project_id)[0]).toEqual({
      card_id: "C-1",
      favorited_at: "2026-01-01T00:00:08.000Z",
    });
  });
});

test("C-982: a favorite needs an existing member and card, and goes with its card", () => {
  withTempStore((store) => {
    seed(store);
    const db = store.database;
    expect(() =>
      set(store, OWNER, "C-404", true, "2026-01-01T00:00:01.000Z"),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      set(store, "M-404", "C-1", true, "2026-01-01T00:00:01.000Z"),
    ).toThrow(/FOREIGN KEY/);
    set(store, OWNER, "C-3", true, "2026-01-01T00:00:01.000Z");
    const version = favoritesVersion(store);
    db.prepare("DELETE FROM cards WHERE project_id = ? AND id = ?").run(
      project_id,
      "C-3",
    );
    expect(listCardFavorites(db, OWNER, project_id)).toEqual([]);
    expect(favoritesVersion(store)).toBe(version + 1);
  });
});
