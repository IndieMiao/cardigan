/**
 * C-1008: hot `needs-you/counts` reads on a synthetic fixture, as the read
 * worker runs them. Build the workspace first (`pnpm build`), generate a
 * fixture (`pnpm fixture:generate --out NEW_DIR --profile production-2612`),
 * then:
 *
 *   node test-support/needs-counts-bench.mjs --db NEW_DIR/cardigan.db \
 *     [--project synthetic] [--reads 30] [--role owner|member|observer] \
 *     [--now 2026-06-15T12:00:00.000Z]
 *
 * The fixture is only read. Output is one JSON line: the first (cold) read,
 * p50 and p95 of the later reads in ms, and the counts body.
 */
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { Store } from "@cardigan/store";
import { runWorkbenchRead } from "../dist/web/read-ops.js";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    project: { type: "string", default: "synthetic" },
    reads: { type: "string", default: "30" },
    role: { type: "string", default: "owner" },
    member: { type: "string", default: "M-1" },
    now: { type: "string", default: "2026-06-15T12:00:00.000Z" },
  },
});
if (!values.db) throw new Error("--db is required");
const store = Store.open({ dbPath: values.db });
try {
  const op = {
    kind: "needs",
    project: values.project,
    counts: true,
    now: values.now,
    mergeGateStatus: "enabled",
    member: values.member,
    ...(values.role === "owner"
      ? {}
      : { viewer: { role: values.role, member_id: values.member } }),
  };
  const times = [];
  let body;
  for (let i = 0; i <= Number(values.reads); i++) {
    const started = performance.now();
    body = (await runWorkbenchRead(store, op)).body;
    times.push(performance.now() - started);
  }
  const [cold, ...hot] = times;
  hot.sort((a, b) => a - b);
  const at = (q) =>
    hot[Math.min(hot.length - 1, Math.ceil(q * hot.length) - 1)];
  process.stdout.write(
    `${JSON.stringify({
      cold_ms: Number(cold.toFixed(1)),
      p50_ms: Number(at(0.5).toFixed(1)),
      p95_ms: Number(at(0.95).toFixed(1)),
      body: JSON.parse(body ?? "null"),
    })}\n`,
  );
} finally {
  store.close();
}
