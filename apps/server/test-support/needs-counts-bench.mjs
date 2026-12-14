/**
 * C-1008: hot `needs-you/counts` reads on a synthetic fixture, as the read
 * worker runs them. Build the workspace first (`pnpm build`), generate a
 * fixture (`pnpm fixture:generate --out NEW_DIR --profile production-2612`),
 * then:
 *
 *   node test-support/needs-counts-bench.mjs --db NEW_DIR/cardigan.db \
 *     [--project synthetic] [--reads 30] [--role owner|member|observer] \
 *     [--now 2026-06-15T12:00:00.000Z | --now clock] [--cpu]
 *
 * C-1018: `--now clock` reads at the wall clock, a new instant per read, as
 * the server does (use it on a copy of a production snapshot). `--cpu`
 * samples the hot reads and prints where their time goes, as function names
 * and source lines only. The database is opened query-only, without
 * migrations, like a read worker's connection. Output is one JSON line: the
 * first (cold) read, p50 and p95 of the later reads in ms, the counts body
 * and, with `--cpu`, the profile summary.
 */
import { Session } from "node:inspector/promises";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { Store } from "@cardigan/store";
import { runWorkbenchRead } from "../dist/web/read-ops.js";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    project: { type: "string", default: "synthetic" },
    reads: { type: "string", default: "30" },
    role: { type: "string", default: "owner" },
    member: { type: "string", default: "M-1" },
    now: { type: "string", default: "2026-06-15T12:00:00.000Z" },
    cpu: { type: "boolean", default: false },
  },
});
if (!values.db) throw new Error("--db is required");
const store = Store.open({ dbPath: values.db, migrate: false });
store.database.exec("PRAGMA query_only = ON");

/** Self and inclusive share of the sampled time, by function and line. */
function summarize(profile, perReadMs) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes)
    for (const child of n.children ?? []) parent.set(child, n.id);
  const name = (n) => {
    const url = n.callFrame.url.replace(/^.*\/(packages|apps)\//, "$1/");
    return `${n.callFrame.functionName || "(anonymous)"} ${url}:${n.callFrame.lineNumber + 1}`;
  };
  const hits = new Map();
  for (const id of profile.samples) hits.set(id, (hits.get(id) ?? 0) + 1);
  const self = new Map();
  const inclusive = new Map();
  for (const [id, count] of hits) {
    const own = name(nodes.get(id));
    self.set(own, (self.get(own) ?? 0) + count);
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const key = name(nodes.get(at));
      if (seen.has(key)) continue;
      seen.add(key);
      inclusive.set(key, (inclusive.get(key) ?? 0) + count);
    }
  }
  const total = profile.samples.length || 1;
  const top = (map, n) =>
    [...map]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([fn, count]) => ({
        fn,
        share: Number((count / total).toFixed(3)),
        ms: Number(((perReadMs * count) / total).toFixed(2)),
      }));
  return { self: top(self, 25), inclusive: top(inclusive, 50) };
}

try {
  const clock = values.now === "clock";
  const op = () => ({
    kind: "needs",
    project: values.project,
    counts: true,
    now: clock ? new Date().toISOString() : values.now,
    mergeGateStatus: "enabled",
    projectSettings: {},
    member: values.member,
    ...(values.role === "owner"
      ? {}
      : { viewer: { role: values.role, member_id: values.member } }),
  });
  const times = [];
  let body;
  const read = async () => {
    const started = performance.now();
    body = (await runWorkbenchRead(store, op())).body;
    times.push(performance.now() - started);
  };
  await read();
  const session = values.cpu ? new Session() : undefined;
  if (session) {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 100 });
    await session.post("Profiler.start");
  }
  for (let i = 0; i < Number(values.reads); i++) await read();
  const profile = session
    ? (await session.post("Profiler.stop")).profile
    : undefined;
  session?.disconnect();
  const [cold, ...hot] = times;
  const mean = hot.reduce((sum, ms) => sum + ms, 0) / (hot.length || 1);
  hot.sort((a, b) => a - b);
  const at = (q) =>
    hot[Math.min(hot.length - 1, Math.ceil(q * hot.length) - 1)];
  process.stdout.write(
    `${JSON.stringify({
      cold_ms: Number(cold.toFixed(1)),
      p50_ms: Number(at(0.5).toFixed(1)),
      p95_ms: Number(at(0.95).toFixed(1)),
      body: JSON.parse(body ?? "null"),
      ...(profile ? { cpu: summarize(profile, mean) } : {}),
    })}\n`,
  );
} finally {
  store.close();
}
