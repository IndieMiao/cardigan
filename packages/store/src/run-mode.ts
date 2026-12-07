import type { DatabaseSync } from "node:sqlite";
import type {
  GlobalRepositories,
  RunModeEffect,
  RunModeSetting,
} from "@cardigan/domain";
import { prepare } from "./statements.js";

/** C-896: read on every tick and request; never cached across them. */
export function readRunMode(db: DatabaseSync): RunModeSetting | undefined {
  const row = prepare(db, "SELECT doc FROM run_mode WHERE singleton = 1").get();
  return row ? (JSON.parse(String(row.doc)) as RunModeSetting) : undefined;
}

/** The caller's write transaction commits the mode and its audit event together. */
export function persistRunModeEffect(
  db: DatabaseSync,
  tx: Pick<GlobalRepositories, "global_events">,
  effect: RunModeEffect,
): void {
  prepare(
    db,
    "INSERT INTO run_mode (singleton, doc) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET doc = excluded.doc",
  ).run(JSON.stringify(effect.setting));
  tx.global_events.append(effect.event);
}
