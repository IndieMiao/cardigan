/**
 * C-964: where an unfiltered board refresh's `read_query_scope` goes, on a
 * live database, without changing it. Run it with the deployed build:
 *
 *   node scope-profile.mjs --db cardigan.db --dist <deployed apps/server/dist> \
 *     --project sensen-godot [--reads 30] [--interval-ms 2000] [--query PARAMS]
 *
 * It opens the database exactly as a Workbench read worker does (the build's
 * own Store, `migrate: false`, `PRAGMA query_only = ON`, so it never writes),
 * warms every project as a read worker does, then reads the project's
 * unfiltered board as the Workbench refresh does (`since_version` of the
 * previous read), `--reads` times, `--interval-ms` apart, so the background
 * writes of the live system land between reads as they do in production.
 *
 * For every read it records, besides the build's own segment timings:
 * - each SQL statement's executions, rows and time (statements are the
 *   build's own SQL text, shortened; bound values are never recorded);
 * - `JSON.parse` calls, bytes and time, attributed to the statement whose
 *   rows were being decoded (the last statement run before the parse);
 * - garbage collection time during the read;
 * - a sampled CPU profile: self time per function of the build (name, file
 *   name and line only);
 * and right after it, in a second read transaction, the build's
 * `scopeCardIds` and `scopedCardState` for the same page (the scope alone,
 * with every cache already refreshed) and how many rows of each kind the
 * scope holds.
 *
 * Prints one JSON line: environment facts (node version, collator locale,
 * CPU count, load average, command state scope), warm-up time, and the
 * median / p90 of every figure. No document body, title, id or bound value
 * is printed. Only node built-ins and the given build are loaded.
 */
import { realpathSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { availableParallelism, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { StatementSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    dist: { type: "string" },
    project: { type: "string" },
    reads: { type: "string" },
    "interval-ms": { type: "string" },
    query: { type: "string" },
  },
});
if (!values.db || !values.project)
  throw new Error("Expected --db cardigan.db and --project PROJECT");
const dist = resolve(
  values.dist ?? fileURLToPath(new URL("../dist", import.meta.url)),
);
const project = values.project;
const reads = Number(values.reads ?? 30);
const interval = Number(values["interval-ms"] ?? 2000);
if (!Number.isSafeInteger(reads) || reads < 1) throw new Error("bad --reads");
if (!Number.isSafeInteger(interval) || interval < 0)
  throw new Error("bad --interval-ms");

const { Store } = await import(
  pathToFileURL(
    realpathSync(join(dist, "../node_modules/@cardigan/store/dist/index.js")),
  ).href
);
const { runWorkbenchRead } = await import(
  pathToFileURL(join(dist, "web/read-ops.js")).href
);
const { readNeedsState } = await import(
  pathToFileURL(join(dist, "web/needs-state.js")).href
);
const { readCardsPage } = await import(
  pathToFileURL(join(dist, "web/cards-page.js")).href
);
const sqlState = await import(
  pathToFileURL(join(dist, "web/sql-state.js")).href
);

// --- Instrumentation: SQL statements, JSON.parse and GC, per read. ---
let recording;
let lastSql = "(none)";
const shorten = (sql) => sql.replace(/\s+/g, " ").trim().slice(0, 140);
const bucket = (sql) => {
  let entry = recording.sql.get(sql);
  if (!entry) {
    entry = {
      calls: 0,
      rows: 0,
      ms: 0,
      parse_calls: 0,
      parse_kb: 0,
      parse_ms: 0,
    };
    recording.sql.set(sql, entry);
  }
  return entry;
};
const timed = (name) => {
  const original = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) {
    if (!recording) return original.apply(this, args);
    const sql = shorten(this.sourceSQL);
    lastSql = sql;
    const started = performance.now();
    const result = original.apply(this, args);
    const entry = bucket(sql);
    entry.calls++;
    entry.ms += performance.now() - started;
    if (Array.isArray(result)) entry.rows += result.length;
    else if (result) entry.rows++;
    if (name !== "iterate") return result;
    // Iteration time is the statement's too; the loop body's parses are not.
    const iterator = result;
    return {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        if (!recording) return iterator.next();
        const at = performance.now();
        const step = iterator.next();
        lastSql = sql;
        entry.ms += performance.now() - at;
        if (!step.done) entry.rows++;
        return step;
      },
      return(value) {
        return iterator.return ? iterator.return(value) : { done: true, value };
      },
    };
  };
};
for (const name of ["all", "get", "iterate", "run"]) timed(name);
const parse = JSON.parse;
JSON.parse = (text, reviver) => {
  if (!recording) return parse(text, reviver);
  const started = performance.now();
  try {
    return parse(text, reviver);
  } finally {
    const entry = bucket(lastSql);
    entry.parse_calls++;
    entry.parse_kb += String(text).length / 1024;
    entry.parse_ms += performance.now() - started;
  }
};
const gcs = [];
new PerformanceObserver((list) => {
  for (const entry of list.getEntries())
    gcs.push({ start: entry.startTime, ms: entry.duration });
}).observe({ entryTypes: ["gc"] });
const flushGc = () => new Promise((done) => setTimeout(done, 20));
const gcWithin = (from, to) =>
  gcs
    .filter((g) => g.start >= from && g.start <= to)
    .reduce((sum, g) => sum + g.ms, 0);
const inspector = new Session();
inspector.connect();
await inspector.post("Profiler.enable");
await inspector.post("Profiler.setSamplingInterval", { interval: 200 });
/** Self time (ms) per function: `name file:line`, file name only. */
function selfTimes(profile) {
  const ms = new Map();
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  // Each sample's time is the gap until the next sample (microseconds).
  const counts = new Map();
  profile.samples.forEach((id, i) => {
    const gap = profile.timeDeltas[i + 1] ?? 0;
    counts.set(id, (counts.get(id) ?? 0) + gap / 1000);
  });
  for (const [id, spent] of counts) {
    const frame = byId.get(id)?.callFrame;
    if (!frame) continue;
    const key = `${frame.functionName || "(anonymous)"} ${frame.url ? basename(frame.url) : ""}:${frame.lineNumber + 1}`;
    ms.set(key, (ms.get(key) ?? 0) + spent);
  }
  return ms;
}
async function record(read) {
  await inspector.post("Profiler.start");
  recording = { sql: new Map() };
  lastSql = "(none)";
  const from = performance.now();
  let result;
  try {
    result = await read();
  } finally {
    const to = performance.now();
    const sql = recording.sql;
    recording = undefined;
    const { profile } = await inspector.post("Profiler.stop");
    await flushGc();
    result = {
      result,
      sql,
      cpu: selfTimes(profile),
      ms: to - from,
      gc_ms: gcWithin(from, to),
    };
  }
  return result;
}

// --- Open and warm as a read worker does. ---
const store = Store.open({ dbPath: values.db, migrate: false });
store.database.exec("PRAGMA query_only = ON");
const url = new URL(
  "http://workbench.invalid/api/projects/p/cards?filter=all&view=summary&mode=board&limit=10&sort=updated",
);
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
    cache: { epoch: `scope-profile-${process.pid}` },
  };
};
const warmStarted = performance.now();
for (const p of store.listProjects()) readNeedsState(store, p.id);
const first = await runWorkbenchRead(store, op());
const warmMs = performance.now() - warmStarted;
let since = JSON.parse(first.body).snapshot_version;
const scopeName = store.uow.read((tx) => tx.command_state_scope);

const samples = [];
for (let i = 0; i < reads; i++) {
  await new Promise((done) => setTimeout(done, interval));
  // 1. The refresh itself, as the Workbench sends it.
  const page = await record(() => runWorkbenchRead(store, op(since)));
  const body = parse(page.result.body);
  since = body.snapshot_version;
  // 2. The page's ids again (no cache): the same selection the refresh made.
  const ids = parse(
    JSON.stringify(
      readCardsPage(store, project, new URL(url)).cards.map((c) => c.id),
    ),
  );
  // 3. The scope alone, every cache refreshed by the read above.
  const scope = await record(() =>
    store.uow.read((tx) => {
      const at = performance.now();
      const final = sqlState.scopeCardIds
        ? sqlState.scopeCardIds(tx, project, ids)
        : ids;
      const idsMs = performance.now() - at;
      const state = sqlState.scopedCardState(store, tx, project, ids, {
        cardEventsFromLog: true,
        cachedEntities: true,
      });
      return {
        ids_ms: idsMs,
        shape: {
          page_cards: ids.length,
          scope_ids: final.length,
          ...Object.fromEntries(
            [
              "cards",
              "work_items",
              "assignments",
              "runs",
              "deliveries",
              "reviews",
              "decisions",
              "human_actions",
              "attachments",
              "events",
              "timeline",
            ].map((k) => [k, state[k].length]),
          ),
        },
      };
    }),
  );
  samples.push({
    delta: body.delta === true,
    timings: page.result.timings,
    page_ms: page.ms,
    page_gc_ms: page.gc_ms,
    page_sql: page.sql,
    page_cpu: page.cpu,
    scope_ms: scope.ms,
    scope_gc_ms: scope.gc_ms,
    scope_ids_ms: scope.result.ids_ms,
    scope_sql: scope.sql,
    scope_cpu: scope.cpu,
    shape: scope.result.shape,
  });
}

// --- Summarize: median / p90 of every figure. ---
const quantile = (list, q) => {
  const sorted = list
    .filter((v) => typeof v === "number")
    .sort((a, b) => a - b);
  if (!sorted.length) return undefined;
  const v = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return Math.round(v * 10) / 10;
};
const stats = (list) => ({
  p50: quantile(list, 0.5),
  p90: quantile(list, 0.9),
});
const sqlSummary = (key) => {
  const names = new Set(samples.flatMap((s) => [...s[key].keys()]));
  return [...names]
    .map((sql) => {
      const of = (field) => samples.map((s) => s[key].get(sql)?.[field] ?? 0);
      return {
        sql,
        calls: stats(of("calls")).p50,
        rows: stats(of("rows")).p50,
        ms: stats(of("ms")),
        parse_calls: stats(of("parse_calls")).p50,
        parse_kb: stats(of("parse_kb")).p50,
        parse_ms: stats(of("parse_ms")),
      };
    })
    .filter((s) => (s.ms.p90 ?? 0) + (s.parse_ms.p90 ?? 0) >= 0.5)
    .sort(
      (a, b) =>
        (b.ms.p50 ?? 0) +
        (b.parse_ms.p50 ?? 0) -
        (a.ms.p50 ?? 0) -
        (a.parse_ms.p50 ?? 0),
    );
};
const totals = (key) => {
  const sum = (s, field) =>
    [...s[key].values()].reduce((n, e) => n + e[field], 0);
  return {
    sql_ms: stats(samples.map((s) => sum(s, "ms"))),
    parse_ms: stats(samples.map((s) => sum(s, "parse_ms"))),
    parse_kb: stats(samples.map((s) => sum(s, "parse_kb"))),
  };
};
/** The functions with the most self time (median over reads), top 30. */
const cpuSummary = (key) => {
  const names = new Set(samples.flatMap((s) => [...s[key].keys()]));
  return [...names]
    .map((fn) => [fn, stats(samples.map((s) => s[key].get(fn) ?? 0))])
    .sort((a, b) => (b[1].p50 ?? 0) - (a[1].p50 ?? 0))
    .slice(0, 30)
    .map(([fn, ms]) => ({ fn, ms }));
};
const timingKeys = [
  ...new Set(samples.flatMap((s) => Object.keys(s.timings))),
].sort();
const shapeKeys = Object.keys(samples[0]?.shape ?? {});
console.log(
  JSON.stringify({
    env: {
      node: process.versions.node,
      collator_locale: new Intl.Collator().resolvedOptions().locale,
      cpus: availableParallelism(),
      loadavg_1m: Math.round(loadavg()[0] * 100) / 100,
      command_state: scopeName,
      heap_used_mb: Math.round(process.memoryUsage().heapUsed / 2 ** 20),
    },
    project_reads: reads,
    interval_ms: interval,
    query: values.query ?? "",
    warm_ms: Math.round(warmMs),
    delta_served: samples.filter((s) => s.delta).length,
    timings: Object.fromEntries(
      timingKeys.map((k) => [k, stats(samples.map((s) => s.timings[k]))]),
    ),
    page: {
      ms: stats(samples.map((s) => s.page_ms)),
      gc_ms: stats(samples.map((s) => s.page_gc_ms)),
      ...totals("page_sql"),
      statements: sqlSummary("page_sql"),
      cpu: cpuSummary("page_cpu"),
    },
    scope_alone: {
      ms: stats(samples.map((s) => s.scope_ms)),
      gc_ms: stats(samples.map((s) => s.scope_gc_ms)),
      ids_ms: stats(samples.map((s) => s.scope_ids_ms)),
      ...totals("scope_sql"),
      statements: sqlSummary("scope_sql"),
      cpu: cpuSummary("scope_cpu"),
      shape: Object.fromEntries(
        shapeKeys.map((k) => [k, stats(samples.map((s) => s.shape[k])).p50]),
      ),
    },
  }),
);
inspector.disconnect();
store.close();
