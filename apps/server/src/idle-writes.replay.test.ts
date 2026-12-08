/**
 * C-907: measurement harness for idle dispatcher writes. Skipped unless
 * CARDIGAN_IDLE_WRITES=1; it is a measurement, not a regression gate (that is
 * idle-dispatch-writes.test.ts). It drives dispatcher ticks over a settled
 * state and attributes every transaction to its caller: kind (read / write),
 * duration, the `command_versions` collections it advanced and the rows it
 * inserted, updated (with or without a changed value) or deleted. Numbers,
 * code locations and table names only.
 *
 *   CARDIGAN_IDLE_WRITES=1 pnpm --filter @cardigan/server \
 *     exec vitest run src/idle-writes.replay.test.ts --silent=false
 *
 * FIXTURE_DB=<path> runs against a copy of a synthetic database instead
 * (`pnpm fixture:generate --out <new dir> --profile production-like`); the
 * file itself is never opened. TICKS, WARM (ticks before measuring) and
 * STEP_MS (clock advance per tick, default the 600ms production cadence) tune it.
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postComment } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { Dispatcher } from "./dispatch.js";
import {
  acceptThroughMergeGate,
  m4Fixture,
  m4Scenario,
} from "./m4-fixtures.js";

const TICKS = Number(process.env.TICKS ?? 20);
const WARM = Number(process.env.WARM ?? 5);
const STEP_MS = Number(process.env.STEP_MS ?? 600);

interface Sample {
  readonly kind: "run" | "read";
  readonly ms: number;
  readonly source: string;
  readonly bumped: readonly string[];
  readonly rows: ReadonlyMap<string, number>;
}

test.skipIf(process.env.CARDIGAN_IDLE_WRITES !== "1")(
  "C-907: attribute idle dispatcher transactions",
  async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    const clock = { now: () => new Date(now).toISOString() };
    const scratch = mkdtempSync(join(tmpdir(), "cardigan-c907-"));
    let store: Store;
    let close: () => void;
    if (process.env.FIXTURE_DB) {
      copyFileSync(process.env.FIXTURE_DB, join(scratch, "cardigan.db"));
      now = Date.parse(process.env.FIXTURE_NOW ?? "2026-06-15T12:00:00.000Z");
      store = Store.open({ dbPath: join(scratch, "cardigan.db"), clock });
      close = () => store.close();
    } else {
      const f = m4Fixture({ clock, dataDir: scratch });
      for (let i = 0; i < 8; i++) {
        const s = m4Scenario(f);
        now += 60_000;
        const sha = i.toString(16).padStart(40, "a");
        if (i % 4 === 0) await acceptThroughMergeGate(f, s, sha);
        else if (i % 4 === 1) f.startRun(s.coder);
        else if (i % 4 === 2) {
          f.startRun(s.coder);
          await f.deliver(s.coder, s.development.id, {
            subject: sha,
            verifiers: [s.codeReview.id],
          });
          f.endRun(s.coder);
        }
        f.apply((st, a, p) =>
          postComment(st, a, { card_id: s.card.id, body: "c" }, p),
        );
      }
      store = f.store;
      close = () => f.close();
    }
    const db = store.database;
    db.exec("CREATE TEMP TABLE c907_rows (tbl TEXT, op TEXT)");
    for (const { name } of db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[]) {
      const columns = (
        db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]
      ).map((c) => `OLD."${c.name}" IS NEW."${c.name}"`);
      db.exec(`CREATE TEMP TRIGGER c907_u_${name} AFTER UPDATE ON main."${name}" BEGIN
        INSERT INTO c907_rows VALUES ('${name}', CASE WHEN ${columns.join(" AND ")} THEN 'same' ELSE 'update' END); END;
        CREATE TEMP TRIGGER c907_i_${name} AFTER INSERT ON main."${name}" BEGIN INSERT INTO c907_rows VALUES ('${name}', 'insert'); END;
        CREATE TEMP TRIGGER c907_d_${name} AFTER DELETE ON main."${name}" BEGIN INSERT INTO c907_rows VALUES ('${name}', 'delete'); END;`);
    }
    const versions = () =>
      new Map(
        db
          .prepare(
            "SELECT project_id, collection, version FROM command_versions",
          )
          .all()
          .map((r) => [`${r.project_id}/${r.collection}`, Number(r.version)]),
      );
    let last = versions();
    let recording = false;
    const samples: Sample[] = [];
    store.observe({
      transaction: (kind, ms) => {
        if (!recording) return;
        const current = versions();
        const bumped = [...current]
          .filter(([key, version]) => last.get(key) !== version)
          .map(([key]) => key);
        last = current;
        const rows = new Map(
          db
            .prepare(
              "SELECT tbl || ':' || op AS k, COUNT(*) AS n FROM c907_rows GROUP BY tbl, op",
            )
            .all()
            .map((r) => [String(r.k), Number(r.n)]),
        );
        db.exec("DELETE FROM c907_rows");
        // The first two frames below the Store name the caller.
        const source = (new Error().stack ?? "")
          .split("\n")
          .filter(
            (line) =>
              /\/src\//.test(line) &&
              !/store\/src\/store\.ts|idle-writes|tick-profile/.test(line),
          )
          .slice(0, 2)
          .map((line) =>
            line
              .trim()
              .replace(/^at /, "")
              .replace(/\(?\S*\/src\/([^:)]+):(\d+):\d+\)?/, "$1:$2"),
          )
          .join(" < ");
        samples.push({ kind, ms, source, bumped, rows });
      },
    });
    const runtime = {
      status: async () => ({
        ok: true as const,
        value: { process: "alive", agent: "idle", observed_seq: 1 },
      }),
      wake: async () => ({ ok: true as const, value: { sent: true } }),
      provision: async () => {
        throw new Error("unused");
      },
      release: async () => ({ ok: true as const, value: undefined }),
      interrupt: async () => ({ ok: true as const, value: undefined }),
      resume_or_replace: async () => {
        throw new Error("unused");
      },
      human_entry: async () => ({ ok: true as const, value: "fixture" }),
    };
    const dispatcher = new Dispatcher({
      store,
      runtime: runtime as never,
      clock,
      snapshot: async () => ({ model: "m", agent_cli_version: "v" }),
      startRun: async () => {},
    });
    for (let i = 0; i < WARM; i++) {
      now += STEP_MS;
      await dispatcher.tick();
    }
    db.exec("DELETE FROM c907_rows");
    last = versions();
    recording = true;
    for (let i = 0; i < TICKS; i++) {
      now += STEP_MS;
      await dispatcher.tick();
    }
    recording = false;
    store.observe(undefined);

    const per = (n: number) => Math.round((n / TICKS) * 100) / 100;
    const of = (kind: Sample["kind"]) => samples.filter((s) => s.kind === kind);
    const rowTotals = (list: readonly Sample[]) => {
      const totals: Record<string, number> = {};
      for (const s of list)
        for (const [k, n] of s.rows) totals[k] = (totals[k] ?? 0) + n;
      return totals;
    };
    const sources = new Map<string, Sample[]>();
    for (const s of samples) {
      const key = `${s.kind} ${s.source}`;
      sources.set(key, [...(sources.get(key) ?? []), s]);
    }
    const report = {
      projects: store.listProjects().length,
      ticks: TICKS,
      per_tick: {
        transactions: per(samples.length),
        reads: per(of("read").length),
        writes: per(of("run").length),
        writes_changing_rows: per(of("run").filter((s) => s.rows.size).length),
        writes_advancing_versions: per(
          of("run").filter((s) => s.bumped.length).length,
        ),
        read_ms: per(of("read").reduce((sum, s) => sum + s.ms, 0)),
        write_ms: per(of("run").reduce((sum, s) => sum + s.ms, 0)),
      },
      rows: rowTotals(samples),
      sources: [...sources].map(([source, list]) => ({
        source,
        per_tick: per(list.length),
        ms_per_tick: per(list.reduce((sum, s) => sum + s.ms, 0)),
        advancing_versions: list.filter((s) => s.bumped.length).length,
        rows: rowTotals(list),
      })),
    };
    console.log(JSON.stringify(report, null, 1));
    close();
    rmSync(scratch, { recursive: true, force: true });
    expect(samples.length).toBeGreaterThan(0);
  },
  600_000,
);
