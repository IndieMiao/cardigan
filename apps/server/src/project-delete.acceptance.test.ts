import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, runProjectDelete } from "@cardigan/cli";
import { type ProjectId, postComment } from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { countProjectRows, Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { m3Fixture } from "../test-support/m3-acceptance.js";
import type { ControlPlaneOptions } from "./assembly.js";
import { stubGit } from "./git-test-support.js";
import { type CardiganServer, startCardiganServer } from "./server.js";

/**
 * C-1046 acceptance: `cardigan project delete` against a server that keeps
 * running. The server's Store holds the project in its caches when the CLI
 * deletes it through its own connection; afterwards no loop tick, cached
 * view or late write brings a row of the project back, and the other
 * project carries on.
 */

let dataDir: string;
let store: Store;
let server: CardiganServer | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cg-project-delete-"));
  store = Store.open({ dataDir });
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function dispatcher(): Omit<ControlPlaneOptions, "store" | "git"> {
  return {
    runtime: {
      status: vi.fn(),
      wake: vi.fn(),
      provision: vi.fn(),
      release: vi.fn(),
      interrupt: vi.fn(),
      resume_or_replace: vi.fn(),
      human_entry: vi.fn(),
      async *events() {},
    },
    snapshot: vi.fn(),
    startRun: vi.fn(),
    onError: vi.fn(),
    // Every loop with its own cadence ticks many times within the test.
    intervalMs: 10,
    reconcileIntervalMs: 10,
    hostOpsPatrolIntervalMs: 10,
    mergeIntervalMs: 10,
    cleanupIntervalMs: 10,
    backupIntervalMs: 10,
    centralMaintenanceIntervalMs: 10,
    centralCruftIntervalMs: 10,
    attachmentIntervalMs: 10,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a deleted project's rows stay at zero while the server runs on without a restart", async () => {
  const alpha = m3Fixture("alpha", store);
  const doomed = m3Fixture("doomed", store);
  for (const f of [alpha, doomed]) {
    f.start(f.coder);
    await f.delivery();
    f.comment();
  }
  const project = "doomed" as ProjectId;
  server = await startCardiganServer({
    config: { dataDir, host: "127.0.0.1", port: 0 },
    store,
    git: stubGit(),
    dispatcher: dispatcher(),
    warn: () => {},
  });
  // The server's caches hold the project.
  expect(
    store.uow.read((tx) => loadCommandState(tx, project).cards),
  ).toHaveLength(1);
  const before = countProjectRows(store.database, project);
  expect(before.length).toBeGreaterThan(10);

  const out: string[] = [];
  const io: CliIo = {
    env: { CARDIGAN_DATA_DIR: dataDir, CARDIGAN_CONFIG_DIR: dataDir },
    cwd: dataDir,
    platform: "linux",
    signals: { on: () => undefined, off: () => undefined },
    stdout: (line) => out.push(line),
    stderr: (line) => out.push(line),
    spawnInherit: () => {
      throw new Error("no terminal");
    },
    captureCommand: async () => ({ code: 1, stdout: "", stderr: "" }),
  };
  const stopped: string[] = [];
  const code = await runProjectDelete(
    [project, "--confirm", project, "--skip-github"],
    io,
    {
      execution: { mode: "local", dataDir },
      stop: async ({ store: cli, project_id, assignment_id }) => {
        stopped.push(assignment_id);
        cli.uow.run((tx) => {
          const a = tx.assignments.get(project_id, assignment_id);
          if (a)
            tx.assignments.put(project_id, {
              ...a,
              runtime_ref: null,
              runtime_state: "released",
            });
        });
        return { released: true, aborted: false, held: true };
      },
    },
  );
  expect(code, out.join("\n")).toBe(0);
  expect(stopped).toContain(doomed.coder.id);
  expect(countProjectRows(store.database, project)).toEqual([]);

  // The server keeps ticking: its loops run every 10 ms for two seconds,
  // more ticks than two minutes at their production cadence; nothing of the
  // project comes back.
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    expect(countProjectRows(store.database, project)).toEqual([]);
  }
  // Its cached view is gone, and a late write from the old view leaves nothing.
  expect(store.uow.read((tx) => loadCommandState(tx, project).cards)).toEqual(
    [],
  );
  expect(() => doomed.comment()).toThrow();
  expect(() =>
    store.uow.run((tx) =>
      tx.cards.put(project, { ...doomed.card, title: "late" }),
    ),
  ).not.toThrow();
  expect(countProjectRows(store.database, project)).toEqual([]);

  // The other project is untouched and still served by the same server.
  expect(store.listProjects().map((p) => p.id)).toEqual(["alpha"]);
  const comments = () =>
    store.uow
      .read((tx) => loadCommandState(tx, "alpha" as ProjectId).timeline)
      .filter((e) => e.type === "comment").length;
  const earlier = comments();
  alpha.apply((s, a, p) =>
    postComment(s, a, { card_id: alpha.card.id, body: "still here" }, p),
  );
  expect(comments()).toBe(earlier + 1);
  // Still the same server answering, never restarted.
  const reply = await fetch(server.url, { method: "GET" });
  await reply.body?.cancel();
  expect(reply.status).toBeLessThan(500);
});
