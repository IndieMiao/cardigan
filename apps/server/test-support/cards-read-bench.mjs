/**
 * C-949: where a card page's `read_query` goes, segment by segment, on a
 * disposable copy of a synthetic fixture. Build apps/server first, then:
 *
 *   node test-support/cards-read-bench.mjs --db FIXTURE.db --work NEW_DIR \
 *     [--dist DIR] [--reads 21] [--actors] [--closed 0.85] [--linked] \
 *     [--history] [--query PARAMS] [--delta] [--analyze] [--churn all]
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
 * C-960: `--linked` links the cards as sensen-godot's are (related cards,
 * stories and children, prerequisites, decisions on other cards, and
 * deliveries and reviews as many and as large as there; see below), which is
 * what makes an unfiltered board's scope pull in linked cards round after
 * round. `--query "overview=progress"` adds page parameters (a filtered
 * board); `--delta` asks each read for the change since the previous one, as
 * the Workbench's refresh does.
 * C-964: `--history` adds what production's profile (C-964#7) showed the
 * board's scope still holds there: attachments with their upload events,
 * decision follow-up events, a run for every delivery and review, run
 * documents and human actions as large as production's (see the block
 * below). Run it with `LC_ALL=zh_CN.UTF-8`: production's collator is zh-CN.
 * C-966: `--global` adds what every project's board shares in production
 * (C-966#4): assignment documents as large as production's (3790 characters
 * on average, 5166 in all) and a second project shaped like the other one
 * there (P1: 2844 assignments, 14735 runs), and before each read rewrites one
 * of that project's assignments, as an Agent's MCP activity does; every
 * project's command state version and the employee summary follow all
 * projects' assignments.
 * `--analyze` gives the planner production's statistics (`PRAGMA optimize`,
 * as db-optimize.ts does); `--churn all` also rewrites one row of every
 * cached collection before each read.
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
    linked: { type: "boolean" },
    history: { type: "boolean" },
    query: { type: "string" },
    delta: { type: "boolean" },
    analyze: { type: "boolean" },
    churn: { type: "string" },
    global: { type: "boolean" },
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
if (values.linked) {
  // C-960: how sensen-godot's cards link to each other (C-960#6: 1136 related
  // links on 710 cards, 56 stories with 362 children, 46% of cards with a
  // prerequisite, decisions and work items pointing at other cards, ~2.8
  // deliveries and ~3.6 reviews per card). The unfiltered board's scope
  // follows these links round by round (6 rounds, 42 → 227 cards there).
  const cards = db
    .prepare(
      "SELECT id FROM cards WHERE project_id = ? ORDER BY CAST(substr(id, 3) AS INTEGER)",
    )
    .all(project)
    .map((r) => String(r.id));
  const index = new Map(cards.map((id, i) => [id, i]));
  // Links stay within a group of 52 neighbouring cards (a feature area with
  // its four stories); only waits for another card's merge cross groups.
  const near = (i, back) => {
    const start = i - (i % 52);
    return cards[Math.max(1, start + ((((i - start - back) % 52) + 52) % 52))];
  };
  const earlier = (i, back) => cards[Math.max(1, i - back)];
  const setCard = db.prepare(
    "UPDATE cards SET doc = json_set(doc, '$.related_cards', json(?), '$.depends_on_cards', json(?)) WHERE project_id = ? AND id = ?",
  );
  const parent = db.prepare(
    "UPDATE cards SET doc = json_set(doc, '$.parent_card_id', ?) WHERE project_id = ? AND id = ?",
  );
  const story = db.prepare(
    "UPDATE cards SET doc = json_set(doc, '$.story', json('{}'), '$.template', 'story', '$.status', ?) WHERE project_id = ? AND id = ?",
  );
  db.exec("BEGIN");
  cards.forEach((id, i) => {
    if (i < 40) return;
    // 0–5 related cards (1.6 on average) in the card's group.
    const links = [1, 3, 7, 19, 47]
      .slice(0, [0, 0, 0, 1, 1, 1, 2, 2, 4, 5][i % 10])
      .map((back) => near(i, back))
      .filter((link) => link !== id);
    const depends = i % 13 < 6 ? [near(i, 2)] : [];
    setCard.run(
      JSON.stringify([...new Set(links)]),
      JSON.stringify(depends),
      project,
      id,
    );
  });
  // A story every 13 cards, with the next 2–12 cards as its children; all
  // but the newest few are finished, as in production.
  for (let at = 40, s = 0; at < cards.length; at += 13, s++) {
    story.run(
      at < cards.length - 80 ? "done" : "in_progress",
      project,
      cards[at],
    );
    for (const child of cards.slice(at + 1, at + 1 + [2, 4, 4, 8, 12][s % 5]))
      parent.run(cards[at], project, child);
  }
  // Decisions that also concern another card: an affected card, a work item
  // of another card, or a card whose merge they wait for. Settled history
  // carries them; the newest cards (the ones still open) have none yet.
  const items = db
    .prepare(
      "SELECT id, card_id FROM work_items WHERE project_id = ? ORDER BY rowid",
    )
    .all(project);
  const firstItem = new Map();
  for (const w of items)
    if (!firstItem.has(String(w.card_id)))
      firstItem.set(String(w.card_id), String(w.id));
  const decisions = db
    .prepare("SELECT rowid AS r, doc FROM decisions WHERE project_id = ?")
    .all(project);
  const updateDecision = db.prepare(
    "UPDATE decisions SET doc = ? WHERE rowid = ?",
  );
  decisions.forEach((row, n) => {
    const q = JSON.parse(String(row.doc));
    const i = index.get(q.card_id);
    if (i === undefined || i < 40 || i >= cards.length - 80) return;
    let changed = false;
    if (n % 20 === 0) {
      q.affected_cards = [...new Set([...q.affected_cards, near(i, 11)])];
      changed = true;
    }
    const item = firstItem.get(near(i, 5));
    if (n % 20 === 10 && item) {
      q.affected_work_items = [...new Set([...q.affected_work_items, item])];
      changed = true;
    }
    if (n % 25 === 7) {
      q.ready_when = { kind: "card_merged", card_id: earlier(i, 23) };
      changed = true;
    }
    if (changed) updateDecision.run(JSON.stringify(q), row.r);
  });
  // Deliveries and reviews as many and as large as production's: each
  // produce item gets three more superseded versions, each reviewed once
  // (every other one twice), with test results and known gaps written out.
  const insertDelivery = db.prepare(
    "INSERT INTO deliveries (project_id, id, work_item_id, doc) VALUES (?, ?, ?, ?)",
  );
  const insertReview = db.prepare(
    "INSERT INTO reviews (project_id, id, delivery_id, doc) VALUES (?, ?, ?, ?)",
  );
  const verifiers = new Map();
  for (const w of items) {
    const list = verifiers.get(String(w.card_id)) ?? [];
    list.push(String(w.id));
    verifiers.set(String(w.card_id), list);
  }
  const prose = (n) =>
    "合成交付说明：覆盖范围、命令与结果、未覆盖的风险。".repeat(n);
  let d = 0;
  let v = 0;
  for (const [card, produce] of firstItem) {
    const checks = (verifiers.get(card) ?? []).filter((id) => id !== produce);
    for (let k = 0; k < 3; k++) {
      const id = `D-${80000 + d++}`;
      insertDelivery.run(
        project,
        id,
        produce,
        JSON.stringify({
          id,
          work_item_id: produce,
          run_id: `R-${80000 + d}`,
          kind: "code",
          summary: prose(3),
          subject: {
            kind: "git_head",
            value: (80000 + d).toString(16).padStart(40, "0"),
          },
          test_results: Array.from({ length: 8 }, (_, t) => ({
            command: `pnpm --filter synthetic test ${t}`,
            result: prose(165),
          })),
          evidence: [],
          attachments: [],
          known_gaps: [{ description: prose(2) }, { description: prose(1) }],
          requested_verifiers: checks,
          status: "superseded",
          plain_summary: {
            changed: prose(1),
            impact: prose(1),
            risk: "无",
          },
        }),
      );
      for (const verifier of checks.slice(0, k % 2 ? 2 : 1)) {
        const review = `V-${80000 + v++}`;
        insertReview.run(
          project,
          review,
          id,
          JSON.stringify({
            id: review,
            delivery_id: id,
            target_sha: (80000 + d).toString(16).padStart(40, "0"),
            work_item_id: verifier,
            run_id: `R-${90000 + v}`,
            kind: "code",
            issues: [
              { severity: "minor", description: prose(60), must_fix: false },
              { severity: "major", description: prose(60), must_fix: true },
            ],
            verdict: "changes_requested",
            blocking: false,
            recheck_required: false,
            attachments: [],
          }),
        );
      }
    }
  }
  db.exec("COMMIT");
}
if (values.history) {
  // C-964: the history behind sensen-godot's cards that C-960's `--linked`
  // still lacked, after the production profile (C-964#7): the board's scope
  // there holds ~16 attachments per card, each with its `attachment_uploaded`
  // event (3945 rows by attachment), ~5 events per decision (2258 rows by
  // decision), and a run for every delivery and review (1605 runs; ~8 per
  // assignment, run documents ~1.9 KB, C-960#8). Here deliveries and reviews
  // pointed at runs that did not exist, attachments had no events and
  // decisions ~1.4 events each.
  const counters = new Map(
    db
      .prepare("SELECT stream, seq FROM event_counters WHERE project_id = ?")
      .all(project)
      .map((r) => [String(r.stream), Number(r.seq)]),
  );
  const nextSeq = (stream) => {
    const seq = (counters.get(stream) ?? 0) + 1;
    counters.set(stream, seq);
    return seq;
  };
  // Dated after the fixture's history, as the newest activity: the board's
  // `updated` lanes then lead with the cards this history touched last.
  let serialId = 0;
  const eventId = () =>
    newUlid(
      Date.parse("2026-06-16T00:00:00.000Z") + serialId,
      Uint8Array.from({ length: 10 }, (_, i) => (serialId >> (i * 3)) & 255),
    );
  const insertEvent = db.prepare(
    "INSERT INTO events (project_id, id, card_id, stream, seq, type, doc) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const assignmentIds = db
    .prepare("SELECT id FROM assignments WHERE project_id = ? ORDER BY id")
    .all(project)
    .map((r) => String(r.id));
  const event = (card, type, payload) => {
    const stream = card ?? "";
    const id = eventId();
    serialId++;
    const seq = nextSeq(stream);
    insertEvent.run(
      project,
      id,
      card,
      stream,
      seq,
      type,
      JSON.stringify({
        id,
        ...(card ? { card_id: card } : {}),
        seq,
        type,
        actor: {
          kind: "assignment",
          project_id: project,
          assignment_id: assignmentIds[serialId % assignmentIds.length],
          role_id: "coder",
          role_version: 29,
          allowed_tools: tools,
          capabilities: ["produce"],
        },
        payload,
        created_at: new Date(
          Date.parse("2026-06-16T00:00:00.000Z") + serialId,
        ).toISOString(),
      }),
    );
  };
  db.exec("BEGIN");
  // Attachments: eight more per card, then every attachment's upload event.
  const attachments = db
    .prepare(
      "SELECT doc FROM attachments WHERE project_id = ? ORDER BY CAST(substr(id, 12) AS INTEGER)",
    )
    .all(project)
    .map((r) => JSON.parse(String(r.doc)));
  const insertAttachment = db.prepare(
    "INSERT INTO attachments (project_id, id, sha256, doc) VALUES (?, ?, ?, ?)",
  );
  const firstOfCard = new Map();
  for (const a of attachments)
    if (a.card_id && !firstOfCard.has(a.card_id)) firstOfCard.set(a.card_id, a);
  let attachmentNumber = 900000;
  for (const a of firstOfCard.values())
    for (let k = 0; k < 8; k++) {
      const id = `attachment-${attachmentNumber++}`;
      const copy = { ...a, id };
      insertAttachment.run(project, id, copy.sha256, JSON.stringify(copy));
      attachments.push(copy);
    }
  for (const a of attachments)
    event(a.card_id ?? null, "attachment_uploaded", { attachment_id: a.id });
  // Decisions: four more events each, on the decision's card.
  for (const row of db
    .prepare(
      "SELECT json_extract(doc, '$.id') AS id, json_extract(doc, '$.card_id') AS card FROM decisions WHERE project_id = ? ORDER BY rowid",
    )
    .all(project))
    for (let k = 0; k < 4; k++)
      event(
        row.card == null ? null : String(row.card),
        "fixture_decision_noted",
        {
          decision_id: String(row.id),
          note: k,
        },
      );
  // Human actions: production has ~0.38 per card (271 on 710, ~2.7 KB each;
  // C-960#6, #8), the fixture nine in all.
  const cardIds = db
    .prepare(
      "SELECT id FROM cards WHERE project_id = ? ORDER BY CAST(substr(id, 3) AS INTEGER)",
    )
    .all(project)
    .map((r) => String(r.id));
  const insertAction = db.prepare(
    "INSERT INTO human_actions (project_id, id, doc) VALUES (?, ?, ?)",
  );
  let action = 90000;
  cardIds.forEach((card, i) => {
    if (i < 40 || i % 3 !== 0) return;
    const id = `H-${action++}`;
    insertAction.run(
      project,
      id,
      JSON.stringify({
        id,
        key: id,
        card_id: card,
        requested_by: `assignment:${assignmentIds[i % assignmentIds.length]}`,
        instructions: "合成人工操作说明：在主机上核对配置并回传结果。".repeat(
          40,
        ),
        why_human: "需要人在主机上操作。",
        expected_return: "回传核对结果。",
        triage: "pm_ops",
        triage_rationale: "合成分拣结果。",
        blocked_work_items: [],
        status: "completed",
      }),
    );
  });
  for (const [stream, seq] of counters)
    db.prepare(
      "INSERT INTO event_counters (project_id, stream, seq) VALUES (?, ?, ?) ON CONFLICT (project_id, stream) DO UPDATE SET seq = excluded.seq",
    ).run(project, stream, seq);
  // Runs: one for every delivery and review that names a missing run, on
  // its work item's assignment; then every run's summary as long as
  // production's documents.
  const assignmentOf = new Map();
  for (const row of db
    .prepare(
      "SELECT id, json_extract(doc, '$.work_item_id') AS item FROM assignments WHERE project_id = ? ORDER BY rowid",
    )
    .all(project))
    if (row.item != null && !assignmentOf.has(String(row.item)))
      assignmentOf.set(String(row.item), String(row.id));
  const template = JSON.parse(
    String(
      db
        .prepare(
          "SELECT doc FROM runs WHERE project_id = ? AND json_extract(doc, '$.status') = 'completed' LIMIT 1",
        )
        .get(project).doc,
    ),
  );
  const insertRun = db.prepare(
    "INSERT OR IGNORE INTO runs (project_id, id, assignment_id, trigger_event_id, doc) VALUES (?, ?, ?, ?, ?)",
  );
  for (const table of ["deliveries", "reviews"])
    for (const row of db
      .prepare(
        `SELECT json_extract(t.doc, '$.run_id') AS run, json_extract(t.doc, '$.work_item_id') AS item FROM ${table} t
        WHERE t.project_id = ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.project_id = t.project_id AND r.id = json_extract(t.doc, '$.run_id'))`,
      )
      .all(project)) {
      const assignment = assignmentOf.get(String(row.item));
      if (!assignment || row.run == null) continue;
      const id = String(row.run);
      const trigger = `bench-${id}`;
      insertRun.run(
        project,
        id,
        assignment,
        trigger,
        JSON.stringify({
          ...template,
          id,
          assignment_id: assignment,
          trigger_event_id: trigger,
        }),
      );
    }
  db.prepare(
    "UPDATE runs SET doc = json_set(doc, '$.summary', ?) WHERE project_id = ?",
  ).run(
    "合成执行摘要：改动、测试命令与结果、未覆盖的风险。".repeat(60),
    project,
  );
  db.exec("COMMIT");
}
if (values.actors) {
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
// C-964: production's background process runs `PRAGMA optimize` after every
// deployment and daily (db-optimize.ts), so its planner has statistics.
const OTHER = "bench-other";
if (values.global) {
  const unwrap = (result) => {
    if (!result.ok) throw new Error(result.error.message);
  };
  unwrap(writer.createProject({ id: OTHER, name: "Bench other project" }));
  // Production's assignment documents carry their launch and tool snapshot.
  const padding = "x".repeat(3500);
  db.exec("BEGIN");
  db.prepare(
    "UPDATE assignments SET doc = json_set(doc, '$.bench_snapshot', ?) WHERE project_id = ?",
  ).run(padding, project);
  db.prepare(
    `INSERT INTO assignments (project_id, id, machine_id, mcp_token_id, doc, last_mcp_activity_at)
    SELECT ?, id, machine_id, 'bench-other-' || mcp_token_id, json_set(doc, '$.project_id', ?), last_mcp_activity_at
    FROM assignments WHERE project_id = ? ORDER BY rowid LIMIT 2844`,
  ).run(OTHER, OTHER, project);
  db.prepare(
    `INSERT INTO runs (project_id, id, assignment_id, trigger_event_id, doc)
    SELECT ?, id, assignment_id, trigger_event_id, doc FROM runs
    WHERE project_id = ? AND assignment_id IN (SELECT id FROM assignments WHERE project_id = ?)
    ORDER BY rowid LIMIT 14735`,
  ).run(OTHER, project, OTHER);
  db.exec("COMMIT");
}
if (values.analyze)
  db.exec("PRAGMA analysis_limit = 1000; PRAGMA optimize = 0x10002");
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
const url = new URL(
  "http://workbench.invalid/api/projects/p/cards?filter=all&view=summary&mode=board&limit=10&sort=updated",
);
// C-960: extra parameters (e.g. `q=...` or `template=dev`) measure a filtered page.
for (const [k, v] of new URLSearchParams(values.query ?? ""))
  url.searchParams.set(k, v);
const op = (since) => {
  const page = new URL(url);
  if (since) page.searchParams.set("since_version", since);
  return {
    kind: "cards",
    project,
    url: page.href,
    version: false,
    cache: { epoch: "bench" },
  };
};
// Warm like a read worker: decode every project, then one page.
for (const p of reader.listProjects()) readNeedsState(reader, p.id);
const first = await runWorkbenchRead(reader, op());
// `--delta`: every read asks for the change since the previous page, as the
// Workbench's refresh does (production's `query_paging: ["delta"]`).
let since = values.delta ? JSON.parse(first.body).snapshot_version : undefined;

const CHURN = [
  "cards",
  "work_items",
  "assignments",
  "runs",
  "deliveries",
  "reviews",
  "decisions",
  "human_actions",
  "attachments",
  "timeline",
];
const churn = (values.churn ?? "")
  .split(",")
  .filter(Boolean)
  .flatMap((t) => (t === "all" ? CHURN : [t]));
if (churn.some((t) => !CHURN.includes(t))) throw new Error("bad --churn");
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
  // C-964: production's background writes touch more than events between
  // two refreshes (runs, assignments, work items, ...). Rewrite the newest
  // row of each listed collection unchanged: its triggers bump the
  // collection's version as any write does.
  for (const table of churn)
    db.prepare(
      `UPDATE ${table} SET doc = doc WHERE rowid = (SELECT max(rowid) FROM ${table} WHERE project_id = ?)`,
    ).run(project);
  // C-966: an Agent of the other project was active (its assignment's MCP
  // activity time moves; nothing else about it changes).
  if (values.global)
    db.prepare(
      "UPDATE assignments SET doc = json_set(doc, '$.bench_seen_at', ?) WHERE project_id = ? AND rowid = (SELECT max(rowid) FROM assignments WHERE project_id = ?)",
    ).run(new Date().toISOString(), OTHER, OTHER);
  const result = await runWorkbenchRead(reader, op(since));
  // C-966: the read's whole run time, as the request log's total less the
  // queue wait: command state plus everything else.
  samples.push({
    ...result.timings,
    read_total: (result.timings.read_state ?? 0) + result.timings.read_query,
  });
  if (values.delta) {
    const body = JSON.parse(result.body);
    if (i > 0 && body.delta !== true) throw new Error("delta not served");
    since = body.snapshot_version;
  }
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
      linked: Boolean(values.linked),
      history: Boolean(values.history),
      query: values.query ?? "",
      delta: Boolean(values.delta),
      global: Boolean(values.global),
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
