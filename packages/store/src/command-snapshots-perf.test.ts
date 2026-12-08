import type { DatabaseSync } from "node:sqlite";
import type { TimelineEntry } from "@cardigan/domain";
import { expect, test } from "vitest";
import { decodeEntity } from "./decode-entity.js";
import { Store } from "./store.js";
import { project_id, withTempStore } from "./test-support.js";

/**
 * C-906: one incremental rebuild at production scale (CDG, 2026-12-07:
 * 255k events, 71k timeline entries). Opt in with CARDIGAN_SNAPSHOT_PERF=1;
 * timing assertions stay out of the default suite.
 *
 * Measured on the cardigan-ci worker, 2026-12-08 (15 rebuilds, one changed
 * timeline row each; 255k events, 71k timeline entries):
 *   before (changed rows + project rescan for the order): median 152.46 ms, max 234.54 ms
 *   after  (changed rows merged into the kept order):     median   1.95 ms, max   3.01 ms
 * First full build: 526 ms (unchanged path, once per process).
 */
const CARDS = 900;
const TIMELINE = 71_000;
const EVENTS = 255_000;
const ROUNDS = 15;

function seed(db: DatabaseSync) {
  const padding = "x".repeat(400);
  db.exec("BEGIN");
  const card = db.prepare(
    "INSERT INTO cards (project_id, id, doc) VALUES (?, ?, ?)",
  );
  for (let c = 1; c <= CARDS; c++)
    card.run(project_id, `C-${c}`, JSON.stringify({ id: `C-${c}`, padding }));
  const timeline = db.prepare(
    "INSERT INTO timeline (project_id, id, card_id, event_seq, doc) VALUES (?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < TIMELINE; i++) {
    // Interleaved across cards, the way comments arrive in production.
    const cardId = `C-${1 + (i % CARDS)}`;
    const seq = 1 + Math.floor(i / CARDS);
    const id = `${cardId}#${seq}`;
    timeline.run(
      project_id,
      id,
      cardId,
      seq,
      JSON.stringify({ id, card_id: cardId, event_seq: seq, body: padding }),
    );
  }
  const event = db.prepare(
    "INSERT INTO events (project_id, id, card_id, stream, seq, type, doc) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < EVENTS; i++) {
    const cardId = `C-${1 + (i % CARDS)}`;
    const seq = 1 + Math.floor(i / CARDS);
    event.run(
      project_id,
      `E-${i}`,
      cardId,
      cardId,
      seq,
      "comment_posted",
      JSON.stringify({ id: `E-${i}`, card_id: cardId, seq, padding }),
    );
  }
  db.exec("COMMIT");
}

/** The pre-C-906 rebuild: decode changed rows, then rescan the project for the order. */
function legacyRebuild(
  db: DatabaseSync,
  entities: Map<string, unknown>,
  since: number,
) {
  for (const row of db
    .prepare(
      `SELECT c.entity_key, t.doc FROM command_rows c
      LEFT JOIN timeline t ON t.project_id = c.project_id AND t.id = json_extract(c.entity_key, '$[0]')
      WHERE c.project_id = ? AND c.collection = ? AND c.version > ?`,
    )
    .all(project_id, "timeline", since)) {
    const key = String(row.entity_key);
    if (row.doc === null) entities.delete(key);
    else entities.set(key, decodeEntity("timeline", String(row.doc)));
  }
  return db
    .prepare(
      "SELECT json_array(t.id) AS entity_key, typeof(doc) FROM timeline t WHERE project_id = ?",
    )
    .all(project_id)
    .map((row) => entities.get(String(row.entity_key)));
}

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

test.skipIf(!process.env.CARDIGAN_SNAPSHOT_PERF)(
  "C-906 one incremental timeline rebuild at production scale is at least 10x faster",
  () => {
    withTempStore((store, dataDir) => {
      seed(store.database);
      const writer = Store.open({ dataDir });
      try {
        const read = () => store.uow.read((tx) => tx.timeline.list(project_id));
        const full = performance.now();
        read();
        const fullMs = performance.now() - full;
        const legacyEntities = new Map<string, unknown>(
          store.database
            .prepare(
              "SELECT json_array(id) AS k, doc FROM timeline WHERE project_id = ?",
            )
            .all(project_id)
            .map((row) => [
              String(row.k),
              decodeEntity("timeline", String(row.doc)),
            ]),
        );
        const version = () =>
          Number(
            store.database
              .prepare(
                "SELECT version FROM command_versions WHERE project_id = ? AND collection = 'timeline'",
              )
              .get(project_id)?.version,
          );
        const before: number[] = [];
        const after: number[] = [];
        for (let round = 0; round < ROUNDS; round++) {
          const since = version();
          const cardId = `C-${1 + round}`;
          writer.database
            .prepare(
              "INSERT INTO timeline (project_id, id, card_id, event_seq, doc) VALUES (?, ?, ?, ?, ?)",
            )
            .run(
              project_id,
              `${cardId}#new`,
              cardId,
              1000 + round,
              JSON.stringify({ id: `${cardId}#new`, round }),
            );
          let started = performance.now();
          const legacy = legacyRebuild(store.database, legacyEntities, since);
          before.push(performance.now() - started);
          started = performance.now();
          const list = read();
          after.push(performance.now() - started);
          expect(list).toEqual(legacy);
          expect((list as TimelineEntry[]).length).toBe(TIMELINE + round + 1);
        }
        const summary = {
          events: EVENTS,
          timeline: TIMELINE,
          first_build_ms: Math.round(fullMs),
          before_median_ms: Number(median(before).toFixed(2)),
          before_max_ms: Number(Math.max(...before).toFixed(2)),
          after_median_ms: Number(median(after).toFixed(2)),
          after_max_ms: Number(Math.max(...after).toFixed(2)),
        };
        process.stderr.write(`C-906 perf ${JSON.stringify(summary)}\n`);
        expect(median(after) * 10).toBeLessThanOrEqual(median(before));
      } finally {
        writer.close();
      }
    });
  },
  600_000,
);
