/**
 * C-905: version checks answer outside the project's read queue, and their
 * versions still match the full reads that follow.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardId, ProjectId } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { call, webHarness } from "../../test-support/web.js";
import {
  NOW,
  project_id,
  seedWebProject,
} from "../../test-support/web-data.js";
import { readCachedCardsPage, readCardsVersion } from "./cards-cache.js";
import { needsSourceVersion, needsVersionInputs } from "./needs-version.js";
import type { WorkbenchReadOp, WorkbenchReadResult } from "./read-ops.js";
import { VersionLane } from "./version-lane.js";

const PASSWORD = "correct horse battery";
const HOLD_MS = 1_500;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/**
 * The real read worker, except that a detail read of `C-HOLD` reaches it only
 * after `HOLD_MS`: the project's worker stays occupied, with no CPU spent.
 */
function holdingWorker(): URL {
  const dir = mkdtempSync(join(tmpdir(), "cardigan-version-lane-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "holding-worker.mjs");
  const real = new URL("../../dist/web/read-worker.js", import.meta.url);
  writeFileSync(
    file,
    `import { parentPort } from "node:worker_threads";
const on = parentPort.on.bind(parentPort);
parentPort.on = (event, listener) =>
  on(event, event !== "message" ? listener : (m) => {
    if (m?.kind === "read" && m.op?.kind === "card" && m.op.card === "C-HOLD")
      setTimeout(() => listener(m), ${HOLD_MS});
    else listener(m);
  });
await import(${JSON.stringify(real.href)});
`,
  );
  return new URL(`file://${file}`);
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cardigan-lane-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const rename = (store: Store, title: string) =>
  store.uow.run((tx) => {
    const c = tx.cards.get(project_id, "C-1" as CardId);
    if (!c) throw new Error("missing fixture");
    tx.cards.put(project_id, { ...c, title });
  });

test("with the project's worker busy, version checks answer within 50 ms, follow writes at once and match the full reads after", async () => {
  const logs: Readonly<Record<string, unknown>>[] = [];
  const f = await webHarness({
    password: PASSWORD,
    diskStore: true,
    clock: { now: () => NOW },
    workbenchReads: {
      workers: 1,
      maxQueue: 16,
      timeoutMs: 30_000,
      workerUrl: holdingWorker(),
    },
    log: (event) => logs.push(event),
  });
  cleanups.push(() => f.close());
  seedWebProject(f.store, f.dataDir);
  const cookie = await f.login(PASSWORD);
  const base = `/api/projects/${encodeURIComponent(project_id)}`;
  const query = "view=summary&sort=id&limit=50";
  const get = async (path: string) => {
    const res = await call(f.port, `${base}${path}`, { cookie });
    expect(res.status, `${path}: ${res.body}`).toBe(200);
    return res.json as Record<string, unknown>;
  };
  const cardsVersion = async () =>
    (await get(`/cards/version?${query}`)).snapshot_version;
  const needsRevision = async () => (await get("/needs-you/version")).revision;
  const timed = async <T>(read: () => Promise<T>) => {
    const started = performance.now();
    const value = await read();
    return { value, ms: performance.now() - started };
  };

  const page = await get(`/cards?${query}`);
  expect(await cardsVersion()).toBe(page.snapshot_version);
  const revision = await needsRevision();
  expect(await needsRevision()).toBe(revision);

  // A heavy read holds the project's only worker.
  const held = call(f.port, `${base}/cards/C-HOLD`, { cookie });
  await new Promise((resolve) => setTimeout(resolve, 100));
  // And another read waits behind it.
  const queued = call(
    f.port,
    `${base}/cards?view=summary&sort=updated&limit=50`,
    { cookie },
  );

  for (let i = 0; i < 3; i++) {
    const cards = await timed(cardsVersion);
    const needs = await timed(needsRevision);
    expect(cards.value).toBe(page.snapshot_version);
    expect(needs.value).toBe(revision);
    expect(cards.ms).toBeLessThan(50);
    expect(needs.ms).toBeLessThan(50);
  }

  // A write during the heavy read moves both versions at once.
  rename(f.store, "Renamed while the worker is busy");
  const changedCards = await timed(cardsVersion);
  const changedNeeds = await timed(needsRevision);
  expect(changedCards.value).not.toBe(page.snapshot_version);
  expect(changedNeeds.value).not.toBe(revision);
  expect(changedCards.ms).toBeLessThan(50);
  expect(changedNeeds.ms).toBeLessThan(50);
  expect((await held).status).toBe(404);
  expect((await queued).status).toBe(200);

  // The full read after it carries the data and the version just announced.
  const after = await get(`/cards?${query}`);
  expect(after.snapshot_version).toBe(changedCards.value);
  expect(JSON.stringify(after)).toContain("Renamed while the worker is busy");
  expect(await cardsVersion()).toBe(after.snapshot_version);

  // The log tells the fast lane from ordinary reads.
  const phases = (route: string) =>
    logs
      .filter((e) => e.event === "web_http" && e.route === route)
      .map((e) => e.phases_ms as Record<string, number>);
  for (const route of [
    "/api/projects/:project_id/cards/version",
    "/api/projects/:project_id/needs-you/version",
  ])
    for (const stages of phases(route)) {
      expect(stages.read_fast, route).toBeGreaterThanOrEqual(0);
      expect(stages.read_queue, route).toBeUndefined();
    }
  const pages = phases("/api/projects/:project_id/cards");
  expect(pages.length).toBeGreaterThan(0);
  for (const stages of pages) {
    expect(stages.read_queue).toBeGreaterThanOrEqual(0);
    expect(stages.read_fast).toBeUndefined();
  }
  // The checks made while the worker was busy used the last state inputs.
  expect(
    phases("/api/projects/:project_id/needs-you/version").some(
      (stages) => stages.read_fast_inputs_age !== undefined,
    ),
  ).toBe(true);
});

/** A lane over a scripted read: `release` answers the pending refreshes. */
function scriptedLane(store: Store, busy: boolean | undefined) {
  const pending: {
    op: WorkbenchReadOp;
    resolve: (result: WorkbenchReadResult) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const lane = new VersionLane({
    store,
    read: (op) =>
      new Promise((resolve, reject) => pending.push({ op, resolve, reject })),
    busy: busy === undefined ? undefined : () => busy,
    hostFacts: async () => ({}),
  });
  const release = () => {
    for (const read of pending.splice(0)) {
      if (read.op.kind !== "needs_version_inputs")
        throw new Error("unexpected");
      read.resolve({
        value: needsVersionInputs(store, read.op.project, read.op.now),
        timings: {},
      });
    }
  };
  return { lane, pending, release };
}

const request = (now = NOW) => ({
  project: project_id as ProjectId,
  context: "ctx",
  now,
  readScope: "scope",
});

test("a busy project's first check does not wait; later checks share one refresh and a failed background refresh is dropped", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  seedWebProject(store, tempDir());
  const { lane, pending, release } = scriptedLane(store, true);
  const stages: Record<string, number> = {};
  const record = (stage: string, ms: number) => {
    stages[stage] = ms;
  };
  // Nothing known yet and the worker busy: answer now, refresh behind.
  const cold = JSON.parse(await lane.needs(request(), record)).revision;
  expect(pending).toHaveLength(1);
  expect(stages.read_fast_wait).toBeUndefined();
  await lane.needs(request());
  expect(pending).toHaveLength(1);
  release();
  await vi.waitFor(async () =>
    expect(JSON.parse(await lane.needs(request())).revision).not.toBe(cold),
  );
  const warm = JSON.parse(await lane.needs(request())).revision;
  expect(pending).toHaveLength(0);
  // Past the phase window the last inputs still answer; one refresh runs.
  const later = new Date(Date.parse(NOW) + 60_000).toISOString();
  await lane.needs(request(later), record);
  await lane.needs(request(later));
  expect(pending).toHaveLength(1);
  expect(stages.read_fast_inputs_age).toBe(60_000);
  pending.splice(0)[0]?.reject(new Error("read_busy"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  // A write changes the revision even before any refresh.
  rename(store, "Renamed");
  const written = JSON.parse(await lane.needs(request(later))).revision;
  expect(written).not.toBe(warm);
  expect(pending).toHaveLength(1);
});

test("inline the lane computes fresh inputs before answering", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  seedWebProject(store, tempDir());
  const { lane, pending, release } = scriptedLane(store, undefined);
  const stages: Record<string, number> = {};
  const answer = lane.needs(request(), (stage, ms) => {
    stages[stage] = ms;
  });
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  release();
  const first = JSON.parse(await answer).revision;
  expect(stages.read_fast_wait).toBeGreaterThanOrEqual(0);
  expect(stages.read_fast).toBeGreaterThanOrEqual(stages.read_fast_wait ?? 0);
  expect(JSON.parse(await lane.needs(request())).revision).toBe(first);
  expect(pending).toHaveLength(0);
});

test("source versions and shared-epoch cards versions ignore rollbacks, so two connections agree", async () => {
  const root = tempDir();
  const store = Store.open({ dataDir: root });
  const other = Store.open({ dataDir: root });
  cleanups.push(() => store.close());
  cleanups.push(() => other.close());
  seedWebProject(store, root);
  const project = project_id as ProjectId;
  const url = new URL("http://fixture/cards?view=summary&sort=id");
  const options = { readScope: "scope", epoch: "server-epoch" };
  const source = (s: Store) => s.uow.read(() => needsSourceVersion(s, project));
  const cards = (s: Store) =>
    readCardsVersion(s, project, url, options).snapshot_version;
  expect(source(other)).toBe(source(store));
  expect(cards(other)).toBe(cards(store));
  expect(
    readCachedCardsPage(other, project, url, options).snapshot_version,
  ).toBe(cards(store));
  expect(() =>
    store.uow.run(() => {
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(source(other)).toBe(source(store));
  expect(cards(other)).toBe(cards(store));
  rename(store, "Renamed");
  expect(source(other)).toBe(source(store));
  expect(cards(other)).toBe(cards(store));
  // Without the shared epoch each connection keeps its own version.
  expect(
    readCardsVersion(store, project, url, { readScope: "scope" })
      .snapshot_version,
  ).not.toBe(
    readCardsVersion(other, project, url, { readScope: "scope" })
      .snapshot_version,
  );
});
