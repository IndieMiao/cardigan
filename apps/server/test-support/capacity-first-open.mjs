/**
 * C-1004: the first home page read after a Web restart, the same read once
 * hot, and light reads while the capacity view rebuilds. Reads only a copy of
 * a synthetic fixture (`synthetic-fixture.mjs`); no configuration or real DB.
 *
 *   node apps/server/test-support/synthetic-fixture.mjs --out <new dir> --profile production-2612
 *   node apps/server/test-support/capacity-first-open.mjs --fixture <that dir> [--rounds 10]
 *
 * Prints one JSON line. Times are milliseconds measured at the client.
 */
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { Store } from "@cardigan/store";
import { resolveWebConfig } from "../dist/web/config.js";
import { startWebServer } from "../dist/web/server.js";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    fixture: { type: "string" },
    rounds: { type: "string" },
    workers: { type: "string" },
  },
});
if (!values.fixture) throw new Error("必须指定合成数据目录 --fixture");
const rounds = Number(values.rounds ?? 10);
const manifest = JSON.parse(
  await readFile(join(values.fixture, "manifest.json"), "utf8"),
);
if (manifest.format !== "cardigan-synthetic-v1")
  throw new Error("只能读取生成器创建的合成数据");
const project = manifest.projects?.[0] ?? "synthetic";
const password = "capacity-first-open";

const dataDir = await mkdtemp(join(tmpdir(), "cardigan-capacity-open-"));
await copyFile(
  join(values.fixture, "cardigan.db"),
  join(dataDir, "cardigan.db"),
);
const store = Store.open({ dbPath: join(dataDir, "cardigan.db") });
store.setWebPassword(password);

const get = (port, path, cookie, init = {}) =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: init.method ?? "GET",
        agent: false,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(init.body
            ? {
                "content-type": "application/json",
                origin: `http://127.0.0.1:${port}`,
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
            ms: performance.now() - started,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
};
const round = (ms) => Math.round(ms * 10) / 10;

const startedAt = performance.now();
const web = await startWebServer({
  store,
  dataDir,
  clock: { now: () => manifest.now },
  queueWarningMinutes: 30,
  log: () => {},
  workbenchReads: {
    dbPath: join(dataDir, "cardigan.db"),
    workers: Number(values.workers ?? 2),
    maxQueue: 64,
    timeoutMs: 30_000,
  },
  config: resolveWebConfig({}, { port: 0 }),
});
// Production holds `ready` for the read warm (C-944, at most 20 s).
await Promise.race([
  web.readsWarmed(),
  new Promise((resolve) => setTimeout(resolve, 20_000)),
]);
const readyMs = performance.now() - startedAt;
const port = web.port;
const login = await get(port, "/api/login", undefined, {
  method: "POST",
  body: JSON.stringify({ password }),
});
if (login.status !== 200) throw new Error(`login ${login.status}`);
const cookie = String(login.headers["set-cookie"]).split(";")[0];
const base = `/api/projects/${encodeURIComponent(project)}`;
const board = `${base}/cards?filter=all&view=summary&sort=updated&mode=board&limit=10`;

/** The home page's first reads, at once, as the browser sends them. */
async function openHome() {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const [session, cards, capacity, counts] = await Promise.all([
    get(port, "/api/session", cookie),
    get(port, board, cookie),
    get(port, `${base}/execution/capacity`, cookie),
    get(port, `${base}/needs-you/counts`, cookie),
  ]);
  loop.disable();
  for (const res of [session, cards, capacity, counts])
    if (res.status !== 200) throw new Error(`home read ${res.status}`);
  return {
    session_ms: round(session.ms),
    cards_ms: round(cards.ms),
    capacity_ms: round(capacity.ms),
    counts_ms: round(counts.ms),
    max_event_loop_delay_ms: round(loop.max / 1e6),
  };
}

const first = await openHome();
const hot = [];
for (let i = 0; i < 5; i++) hot.push(await openHome());

/**
 * Each round moves a counted capacity input (a human run limit), so the next
 * capacity read rebuilds; light reads run beside that rebuild (10 rounds x 5
 * reads per route by default).
 */
const session = [];
const cards = [];
const rebuild = [];
for (let i = 0; i < rounds; i++) {
  store.database
    .prepare(
      "INSERT INTO run_capacity_limits (machine_id, doc) VALUES ('local', ?) ON CONFLICT(machine_id) DO UPDATE SET doc=excluded.doc",
    )
    .run(JSON.stringify({ machine_id: "local", limit: 2 + (i % 2) }));
  const capacity = get(port, `${base}/execution/capacity`, cookie);
  // One session poll and one board read in flight beside the rebuild, the
  // way a single open tab reads; they never queue behind each other.
  const light = async (path, into) => {
    for (let j = 0; j < 5; j++) into.push((await get(port, path, cookie)).ms);
  };
  await Promise.all([light("/api/session", session), light(board, cards)]);
  rebuild.push((await capacity).ms);
}

console.log(
  JSON.stringify({
    project,
    ready_ms: round(readyMs),
    first,
    hot_median_cards_ms: round(
      percentile(
        hot.map((h) => h.cards_ms),
        0.5,
      ),
    ),
    hot_median_capacity_ms: round(
      percentile(
        hot.map((h) => h.capacity_ms),
        0.5,
      ),
    ),
    refresh: {
      rounds,
      capacity_p50_ms: round(percentile(rebuild, 0.5)),
      session_p50_ms: round(percentile(session, 0.5)),
      session_p95_ms: round(percentile(session, 0.95)),
      cards_p50_ms: round(percentile(cards, 0.5)),
      cards_p95_ms: round(percentile(cards, 0.95)),
    },
  }),
);
await web.close();
store.close();
await rm(dataDir, { recursive: true, force: true });
