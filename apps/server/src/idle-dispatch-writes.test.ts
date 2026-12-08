import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acknowledgeRun, finishRun } from "@cardigan/domain";
import { PROJECT_EVENT_STREAM } from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import { Dispatcher } from "./dispatch.js";
import {
  acceptThroughMergeGate,
  type M4Fixture,
  m4Fixture,
  m4Scenario,
} from "./m4-fixtures.js";

const fixtures: M4Fixture[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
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

/**
 * C-907: an idle dispatcher pass neither takes the writer lock nor advances
 * `command_versions`, so read caches keyed on them stay valid; a real change
 * still commits and advances only its own project.
 */
test("idle dispatcher passes leave command versions alone; a real change moves only its project", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cardigan-c907-"));
  dirs.push(dataDir);
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  const clock = { now: () => new Date(now).toISOString() };
  const a = m4Fixture({ project_id: "p-idle-a", dataDir, clock });
  const b = m4Fixture({ project_id: "p-idle-b", dataDir, clock });
  fixtures.push(a, b);
  for (const f of [a, b])
    await acceptThroughMergeGate(f, m4Scenario(f), "a".repeat(40));
  const versions = () =>
    new Map(
      a.store.database
        .prepare("SELECT project_id, collection, version FROM command_versions")
        .all()
        .map((r) => [`${r.project_id}/${r.collection}`, Number(r.version)]),
    );
  let writes = 0;
  a.store.observe({
    transaction: (kind) => {
      if (kind === "run") writes++;
    },
  });
  const dispatcher = new Dispatcher({
    store: a.store,
    runtime: runtime as never,
    clock,
    snapshot: async () => ({ model: "m", agent_cli_version: "v" }),
    startRun: async () => {},
  });
  const tick = async () => {
    now += 600;
    await dispatcher.tick();
  };
  // Settle what the fixture left: the stub runtime never starts the review
  // follow-ups, so their Agents finish them and read their inboxes here.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 3; i++) await tick();
    for (const f of [a, b]) {
      for (const run of f.state().runs) {
        if (["completed", "failed", "cancelled"].includes(run.status)) continue;
        const owner = f
          .state()
          .assignments.find((x) => x.id === run.assignment_id);
        if (!owner) continue;
        if (run.status === "dispatched")
          f.apply(
            (st, actor, p) => acknowledgeRun(st, actor, { run_id: run.id }, p),
            f.actorFor(owner),
          );
        f.apply(
          (st, actor, p) =>
            finishRun(
              st,
              actor,
              { run_id: run.id, outcome: "completed", summary: "done" },
              p,
            ),
          f.actorFor(owner),
        );
      }
      f.store.uow.run((tx) => {
        for (const note of f.store.listNotifications({
          project_id: f.project_id,
          recipient_kind: "assignment",
        }))
          if (note.recipient.kind === "assignment")
            tx.cursors.put(f.project_id, {
              assignment_id: note.recipient.assignment_id,
              card_id: (note.card_id ?? PROJECT_EVENT_STREAM) as never,
              acked_seq: 1_000_000,
            });
      });
    }
  }
  for (let i = 0; i < 3; i++) await tick();

  const idle = versions();
  writes = 0;
  for (let i = 0; i < 5; i++) await tick();
  expect(writes).toBe(0);
  expect(versions()).toEqual(idle);

  // A real change in project A: a new card with assigned Agents.
  m4Scenario(a);
  const created = versions();
  for (let i = 0; i < 3; i++) await tick();
  const moved = [...versions()]
    .filter(([key, version]) => created.get(key) !== version)
    .map(([key]) => key);
  // The dispatcher routes the new card's events to its Agents' inboxes.
  expect(moved).toContain("p-idle-a/notifications");
  expect(moved.filter((key) => !key.startsWith("p-idle-a/"))).toEqual([]);
});
