/**
 * C-949: where a card page's `read_query` goes, segment by segment, on a
 * disposable copy of a synthetic fixture. Build apps/server first, then:
 *
 *   node test-support/cards-read-bench.mjs --db FIXTURE.db --work NEW_DIR \
 *     [--dist DIR] [--reads 21] [--actors] [--closed 0.85]
 *
 * The fixture is copied into NEW_DIR (created, must not exist) and only the
 * copy is touched. `--actors` gives filler events the assignment actor shape
 * production events carry (allowed tool list included), `--closed` closes
 * that share of cards, so the data looks more like a long-running project;
 * `--dependencies` makes every tenth card depend on an earlier one and turns
 * filler events into the completion evidence types (delivery and review
 * events, about production's counts), which every page then reads;
 * `--merge-queue` turns the project's merge queue on (production has it on,
 * which makes a page also read the project's merge state).
 * Before each read one event is appended to an open card through a second
 * connection, as background writes do in production, so every read sees a
 * new version (no page cache hit). Reads run as the read worker does:
 * `runWorkbenchRead` on a query-only connection whose state is warmed first.
 * `--dist` points at another build (e.g. the baseline) to compare.
 * Prints one JSON line: counts and the median / p95 of every timing.
 * No configuration, credentials, production data or HTTP are involved.
 */
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    work: { type: "string" },
    dist: { type: "string" },
    project: { type: "string" },
    reads: { type: "string" },
    actors: { type: "boolean" },
    dependencies: { type: "boolean" },
    closed: { type: "string" },
    "merge-queue": { type: "boolean" },
  },
});
if (!values.db || !values.work)
  throw new Error("Expected --db FIXTURE.db and a new --work directory");
const dist = resolve(
  values.dist ?? fileURLToPath(new URL("../dist", import.meta.url)),
);
const project = values.project ?? "synthetic";
const reads = Number(values.reads ?? 21);
const closed = Number(values.closed ?? 0);
if (!Number.isSafeInteger(reads) || reads < 1) throw new Error("bad --reads");
if (!(closed >= 0 && closed < 1)) throw new Error("bad --closed");

// The Store of the measured build: event log classes must be the ones its
// read code checks with `instanceof`, or the build is measured wrongly.
const { newUlid, Store } = await import(
  pathToFileURL(
    realpathSync(join(dist, "../node_modules/@cardigan/store/dist/index.js")),
  ).href
);

mkdirSync(values.work, { mode: 0o700 });
const dbPath = join(values.work, "bench.db");
copyFileSync(values.db, dbPath);

const writer = Store.open({ dbPath });
const db = writer.database;
if (values.dependencies) {
  // Before `--actors`, so evidence events get the Agent actor shape too.
  const rows = db
    .prepare(
      "SELECT rowid AS r, doc FROM events WHERE project_id = ? AND type = 'fixture_observed' ORDER BY rowid LIMIT 7000",
    )
    .all(project);
  const update = db.prepare(
    "UPDATE events SET type = ?, doc = ? WHERE rowid = ?",
  );
  const cards = db
    .prepare("SELECT id FROM cards WHERE project_id = ? ORDER BY rowid")
    .all(project)
    .map((r) => String(r.id));
  const depend = db.prepare(
    "UPDATE cards SET doc = json_set(doc, '$.depends_on_cards', json(?)) WHERE project_id = ? AND id = ?",
  );
  db.exec("BEGIN");
  rows.forEach((row, i) => {
    const event = JSON.parse(String(row.doc));
    event.type = i % 2 ? "review_submitted" : "delivery_submitted";
    event.payload = {
      delivery_id: `D-${90000 + Math.floor(i / 2)}`,
      ...(i % 2
        ? { review_id: `V-${90000 + i}`, verdict: "pass" }
        : { work_item_id: `W-${90000 + i}`, kind: "code" }),
    };
    update.run(event.type, JSON.stringify(event), row.r);
  });
  for (let i = 40; i < cards.length; i += 10)
    depend.run(JSON.stringify([cards[i - 3]]), project, cards[i]);
  db.exec("COMMIT");
}
if (values.actors) {
  // The shape of an Agent's event actor (tools as in a coder Assignment).
  const tools = [
    "whoami",
    "get_card",
    "get_updates",
    "ack_events",
    "post_comment",
    "heartbeat",
    "finish_run",
    "report_blocker",
    "request_human_action",
    "request_decision",
    "upload_attachment",
    "read_attachment",
    "project_snapshot",
    "get_capability_guide",
    "list_memory",
    "get_memory",
    "search_memory",
    "propose_memory_change",
    "list_shared_files",
    "get_shared_file",
    "upload_shared_file",
    "commit_shared_file",
    "get_check_log",
    "request_macos_check",
    "run_probe",
    "submit_delivery",
    "request_recheck",
    "request_check",
  ];
  const assignments = db
    .prepare("SELECT id FROM assignments WHERE project_id = ? ORDER BY id")
    .all(project)
    .map((r) => String(r.id));
  const rows = db
    .prepare(
      "SELECT rowid AS r, doc FROM events WHERE project_id = ? AND (type = 'fixture_observed' OR (type IN ('delivery_submitted','review_submitted') AND json_extract(doc, '$.actor.kind') = 'system'))",
    )
    .all(project);
  const update = db.prepare("UPDATE events SET doc = ? WHERE rowid = ?");
  db.exec("BEGIN");
  rows.forEach((row, i) => {
    const event = JSON.parse(String(row.doc));
    event.actor = {
      kind: "assignment",
      project_id: project,
      assignment_id: assignments[i % assignments.length],
      role_id: "coder",
      role_version: 29,
      allowed_tools: tools,
      capabilities: ["produce"],
    };
    update.run(JSON.stringify(event), row.r);
  });
  db.exec("COMMIT");
}
if (closed > 0) {
  const ids = db
    .prepare(
      "SELECT id FROM cards WHERE project_id = ? AND json_extract(doc, '$.status') NOT IN ('done','cancelled') AND json_type(doc, '$.story') IS NULL ORDER BY CAST(substr(id, 3) AS INTEGER)",
    )
    .all(project)
    .map((r) => String(r.id));
  const total = Number(
    db
      .prepare("SELECT count(*) AS n FROM cards WHERE project_id = ?")
      .get(project).n,
  );
  const close = db.prepare(
    "UPDATE cards SET doc = json_set(doc, '$.status', 'done', '$.resolution', 'done') WHERE project_id = ? AND id = ?",
  );
  const need = Math.round(total * closed) - (total - ids.length);
  db.exec("BEGIN");
  // Close the oldest open cards, as a project's history does.
  for (const id of ids.slice(0, Math.max(0, need))) close.run(project, id);
  db.exec("COMMIT");
}
if (values["merge-queue"])
  writer.uow.run((tx) =>
    tx.events.append(project, {
      id: newUlid(Date.now(), new Uint8Array(10)),
      seq: tx.ids.nextEventSequence(project, undefined),
      type: "merge_queue_configured",
      actor: { kind: "system", project_id: project },
      payload: { max_batch_size: 4 },
      created_at: new Date().toISOString(),
    }),
  );
// Production's Store bumps these versions on every write; the bench writes
// through `tx.events.append`, which does too.
const open = db
  .prepare(
    "SELECT id FROM cards WHERE project_id = ? AND json_extract(doc, '$.status') NOT IN ('done','cancelled')",
  )
  .all(project)
  .map((r) => String(r.id));

const { runWorkbenchRead } = await import(join(dist, "web/read-ops.js"));
const { readNeedsState } = await import(join(dist, "web/needs-state.js"));
const reader = Store.open({ dbPath, migrate: false });
reader.database.exec("PRAGMA query_only = ON");
const url =
  "http://workbench.invalid/api/projects/p/cards?filter=all&view=summary&mode=board&limit=10&sort=updated";
const op = {
  kind: "cards",
  project,
  url,
  version: false,
  cache: { epoch: "bench" },
};
// Warm like a read worker: decode every project, then one page.
for (const p of reader.listProjects()) readNeedsState(reader, p.id);
const first = await runWorkbenchRead(reader, op);

let serial = 0;
const samples = [];
for (let i = 0; i < reads; i++) {
  const card = open[(i * 7919) % open.length];
  writer.uow.run((tx) =>
    tx.events.append(project, {
      id: newUlid(
        Date.now(),
        Uint8Array.from({ length: 10 }, () => serial++ & 255),
      ),
      card_id: card,
      seq: tx.ids.nextEventSequence(project, card),
      type: "fixture_observed",
      actor: { kind: "system", project_id: project },
      payload: { bench: i },
      created_at: new Date().toISOString(),
    }),
  );
  const result = await runWorkbenchRead(reader, op);
  samples.push(result.timings);
  await new Promise((done) => setTimeout(done, 50));
}
const stat = (key, q) => {
  const values = samples
    .map((s) => s[key])
    .filter((v) => typeof v === "number")
    .sort((a, b) => a - b);
  if (!values.length) return undefined;
  return (
    Math.round(
      values[Math.min(values.length - 1, Math.floor(values.length * q))] * 10,
    ) / 10
  );
};
const keys = [...new Set(samples.flatMap((s) => Object.keys(s)))].sort();
const count = (table) =>
  Number(
    db
      .prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id = ?`)
      .get(project).n,
  );
console.log(
  JSON.stringify({
    dist,
    project,
    reads,
    shape: {
      actors: Boolean(values.actors),
      dependencies: Boolean(values.dependencies),
      closed,
      merge_queue: Boolean(values["merge-queue"]),
    },
    counts: Object.fromEntries(
      [
        "cards",
        "events",
        "timeline",
        "runs",
        "work_items",
        "deliveries",
        "reviews",
      ].map((t) => [t, count(t)]),
    ),
    open_cards: open.length,
    first_read: Object.fromEntries(
      Object.entries(first.timings).map(([k, v]) => [
        k,
        Math.round(v * 10) / 10,
      ]),
    ),
    median: Object.fromEntries(keys.map((k) => [k, stat(k, 0.5)])),
    p95: Object.fromEntries(keys.map((k) => [k, stat(k, 0.95)])),
  }),
);
reader.close();
writer.close();
