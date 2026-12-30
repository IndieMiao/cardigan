import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor, Event } from "@cardigan/domain";
import { afterEach, expect, test } from "vitest";
import {
  fixture as domainFixture,
  human,
  id,
  now,
} from "../../domain/src/commands/test-fixtures.js";
import { CheckRecoveryJournal } from "./check-recovery.js";
import { defaultMigrationsDir, listMigrations } from "./migrate.js";
import { Store } from "./store.js";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing journal fixture");
  return value;
}
const roots: string[] = [],
  stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});
const project = human.project_id,
  card = id("card", 1),
  system: Actor = { kind: "system", project_id: project };
function fixture(store = Store.open({ dbPath: ":memory:" })) {
  stores.push(store);
  store.createProject({ id: project });
  store.uow.run((tx) => {
    for (const c of domainFixture().cards) tx.cards.put(project, c);
  });
  const journal = new CheckRecoveryJournal(store);
  const append = (type: string, payload: Event["payload"], actor = system) =>
    store.uow.run((tx) => {
      const e: Event = {
        id: tx.ids.nextEventId(),
        seq: tx.ids.nextEventSequence(project, card),
        card_id: card,
        type,
        payload,
        actor,
        created_at: now,
      };
      tx.events.append(project, e);
      return e;
    });
  const check = (status: string, actor = system) =>
    append(
      "merge_check_finished",
      { attempt_id: "attempt", candidate_sha: "a".repeat(40), status },
      actor,
    );
  const register = (actor = system) =>
    append(
      "merge_check_checkout_registered",
      {
        attempt_id: "attempt",
        candidate_sha: "a".repeat(40),
        executor_key: "executor",
        binding: {},
      },
      actor,
    );
  return { store, journal, append, check, register };
}

test("authenticated targeted projections ignore forged facts, roll back atomically and remain bounded with 10x unrelated history", () => {
  const f = fixture();
  f.check("running");
  f.register(human);
  expect(f.journal.due(project, "executor", now)).toEqual([]);
  const registration = f.register();
  f.check("failed", human);
  expect(f.journal.due(project, "executor", now)).toEqual([]);
  f.check("failed");
  const first = f.journal.due(project, "executor", now);
  expect(first).toHaveLength(1);
  for (let n = 0; n < 100; n++) f.append("unrelated_history", { value: n });
  const one = f.journal.due(project, "executor", now);
  for (let n = 0; n < 900; n++) f.append("unrelated_history", { value: n });
  expect(f.journal.due(project, "executor", now)).toEqual(one);
  expect(() =>
    f.store.uow.run(() => {
      f.journal.claim(project, required(first[0]), "2099-01-01T00:00:00.000Z");
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(f.journal.get(project, registration.id)?.revision).toBe(0);
  const revision = f.store.uow.run(() =>
    f.journal.claim(project, required(first[0]), "2099-01-01T00:00:00.000Z"),
  );
  expect(revision).toBe(1);
  expect(
    f.store.uow.run(() => f.journal.claim(project, required(first[0]), now)),
  ).toBeUndefined();
  expect(f.journal.due(project, "executor", now)).toEqual([]);
  expect(() =>
    f.store.uow.run(() =>
      f.journal.recheck(
        { ...system, project_id: "other" },
        project,
        registration.id,
      ),
    ),
  ).toThrow("Unauthorized");
  f.store.uow.run(() => f.journal.recheck(human, project, registration.id));
  expect(f.journal.due(project, "executor", now)).toHaveLength(1);
  expect(
    f.store.uow.run(() =>
      f.journal.settle(
        project,
        required(first[0]),
        required(revision),
        { status: "cleaned", reason: "complete", processes: [] },
        "old",
      ),
    ),
  ).toBe(false);
  console.info(
    "C-329 query evidence",
    JSON.stringify({
      historyRows: [100, 1000],
      returnedRegistrations: [
        one.length,
        f.journal.due(project, "executor", now).length,
      ],
    }),
  );
});

test.each([30, 31])(
  "v%s migration initializes old manual outcomes once without modifying history, and restart preserves state and due time",
  (previousVersion) => {
    const root = mkdtempSync(join(tmpdir(), "cg-recovery-migration-"));
    roots.push(root);
    const migrations = join(root, `v${previousVersion}`);
    mkdirSync(migrations);
    for (const m of listMigrations(defaultMigrationsDir).filter(
      (m) => m.version <= previousVersion,
    ))
      writeFileSync(
        join(migrations, `${String(m.version).padStart(4, "0")}_${m.name}.sql`),
        m.sql,
      );
    const dbPath = join(root, "state.sqlite");
    const f = fixture(Store.open({ dbPath, migrationsDir: migrations }));
    f.check("failed");
    const registration = f.register();
    f.append("merge_check_recovery_finished", {
      registration_id: registration.id,
      attempt_id: "attempt",
      status: "manual_attention",
      reason: "unverified",
      processes: [],
    });
    f.append(
      "merge_check_recovery_finished",
      {
        registration_id: registration.id,
        status: "cleaned",
        reason: "complete",
        processes: [],
      },
      human,
    );
    const original = f.store.database
      .prepare("SELECT * FROM events ORDER BY seq")
      .all();
    stores.splice(stores.indexOf(f.store), 1);
    f.store.close();
    let store = Store.open({ dbPath });
    stores.push(store);
    let journal = new CheckRecoveryJournal(store);
    // C-1114 queues the diagnosed-only registration for one full inspection.
    expect(journal.get(project, registration.id)).toMatchObject({
      state: "pending",
      result: { status: "manual_attention", reason: "unverified" },
    });
    expect(
      store.database.prepare("SELECT * FROM events ORDER BY seq").all(),
    ).toEqual(original);
    const row = required(journal.get(project, registration.id));
    store.uow.run(() =>
      journal.claim(project, row, "2099-01-01T00:00:00.000Z"),
    );
    stores.splice(stores.indexOf(store), 1);
    store.close();
    store = Store.open({ dbPath });
    stores.push(store);
    journal = new CheckRecoveryJournal(store);
    expect(store.migrate()).toEqual([]);
    expect(journal.get(project, registration.id)).toMatchObject({
      state: "pending",
      next_inspection_at: "2099-01-01T00:00:00.000Z",
      revision: 1,
    });
    expect(journal.due(project, "executor", now)).toEqual([]);
    expect(
      store.database.prepare("SELECT * FROM events ORDER BY seq").all(),
    ).toEqual(original);
  },
);

test("author precheck system events project into the shared cleanup journal and ignore forged results", () => {
  const f = fixture();
  f.append("precheck_started", {
    attempt_id: "attempt",
    candidate_sha: "a".repeat(40),
    status: "running",
  });
  f.register();
  expect(f.journal.check(project, card, "attempt")?.status).toBe("running");
  f.append(
    "precheck_finished",
    { attempt_id: "attempt", candidate_sha: "a".repeat(40), status: "failed" },
    human,
  );
  expect(f.journal.due(project, "executor", now)).toEqual([]);
  f.append("precheck_finished", {
    attempt_id: "attempt",
    candidate_sha: "a".repeat(40),
    status: "environment_failed",
  });
  expect(f.journal.due(project, "executor", now)).toHaveLength(1);
  expect(f.store.migrate()).toEqual([]);
});
test("v33 upgrades precheck history once without changing events, then journals new precheck results", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-precheck-upgrade-"));
  roots.push(root);
  const migrations = join(root, "old-migrations");
  mkdirSync(migrations);
  for (const m of listMigrations(defaultMigrationsDir).filter(
    (m) => m.version <= 33,
  ))
    writeFileSync(
      join(migrations, `${String(m.version).padStart(4, "0")}_${m.name}.sql`),
      m.sql,
    );
  const dbPath = join(root, "store.sqlite");
  const old = fixture(Store.open({ dbPath, migrationsDir: migrations }));
  old.append("precheck_finished", {
    attempt_id: "attempt",
    candidate_sha: "a".repeat(40),
    status: "failed",
  });
  old.register();
  const original = old.store.database
    .prepare("SELECT * FROM events ORDER BY seq")
    .all();
  stores.splice(stores.indexOf(old.store), 1);
  old.store.close();
  const store = Store.open({ dbPath });
  stores.push(store);
  const journal = new CheckRecoveryJournal(store);
  expect(journal.check(project, card, "attempt")?.status).toBe("failed");
  expect(journal.due(project, "executor", now)).toHaveLength(1);
  expect(
    store.database.prepare("SELECT * FROM events ORDER BY seq").all(),
  ).toEqual(original);
  expect(store.migrate()).toEqual([]);
});

test("C-391: project-stream batch attempts share the recovery projection and reject foreign actors", () => {
  const f = fixture();
  f.register();
  const append = (status: string, actor: Actor = system) =>
    f.store.uow.run((tx) =>
      tx.events.append(project, {
        id: tx.ids.nextEventId(),
        seq: tx.ids.nextEventSequence(project),
        type: "merge_batch_check_finished",
        actor,
        payload: {
          batch_id: "MB-1",
          card_id: card,
          check: {
            attempt_id: "attempt",
            candidate_sha: "a".repeat(40),
            status,
          },
        },
        created_at: now,
      }),
    );
  append("running");
  expect(f.journal.check(project, card, "attempt")?.status).toBe("running");
  append("passed", human);
  expect(f.journal.check(project, card, "attempt")?.status).toBe("running");
  append("interrupted");
  expect(f.journal.check(project, card, "attempt")?.status).toBe("interrupted");
});

test("C-1114: a system adoption creates one journal row; forged or repeated adoptions do not", () => {
  const f = fixture();
  f.check("interrupted");
  const adopt = (actor = system) =>
    f.append(
      "merge_check_residue_adopted",
      {
        attempt_id: "attempt",
        candidate_sha: "a".repeat(40),
        executor_key: "executor",
      },
      actor,
    );
  adopt(human);
  expect(f.journal.registration(project, "attempt")).toBeUndefined();
  const adopted = adopt();
  adopt();
  expect(f.journal.registration(project, "attempt")).toMatchObject({
    registration_id: adopted.id,
    card_id: card,
    binding: { adopted: true },
    state: "pending",
    retries: 0,
    occupied_since: null,
    escalated_at: null,
  });
  expect(f.journal.due(project, "executor", now)).toHaveLength(1);
  expect(f.journal.attempt(project, "attempt")).toMatchObject({
    card_id: card,
    check: { status: "interrupted" },
  });
  expect(f.journal.attempt(project, "other")).toBeUndefined();
});

test("C-1114: retry bookkeeping settles with its revision; a held slot only counts a retry and recheck resets it", () => {
  const f = fixture();
  f.check("failed");
  const registration = f.register();
  const row = required(f.journal.due(project, "executor", now)[0]);
  const revision = required(
    f.store.uow.run(() => f.journal.claim(project, row, now)),
  );
  const occupied = {
    status: "manual_attention",
    reason: "occupied",
    processes: [{ pid: 7, state: "S", wchan: "do_wait" }],
  } as const;
  expect(
    f.store.uow.run(() =>
      f.journal.settle(project, row, revision, occupied, "e", {
        retries: 1,
        occupied_since: now,
        escalated_at: null,
      }),
    ),
  ).toBe(true);
  expect(f.store.uow.run(() => f.journal.retried(project, row, revision))).toBe(
    true,
  );
  expect(
    f.store.uow.run(() => f.journal.retried(project, row, revision + 1)),
  ).toBe(false);
  expect(f.journal.get(project, registration.id)).toMatchObject({
    state: "manual_attention",
    retries: 2,
    occupied_since: now,
    escalated_at: null,
  });
  // Omitted bookkeeping keeps the stored values.
  const current = required(f.journal.get(project, registration.id));
  expect(
    f.store.uow.run(() =>
      f.journal.settle(project, current, revision, occupied, "e"),
    ),
  ).toBe(true);
  expect(f.journal.get(project, registration.id)?.retries).toBe(2);
  f.store.uow.run(() => f.journal.recheck(human, project, registration.id));
  expect(f.journal.get(project, registration.id)).toMatchObject({
    state: "pending",
    retries: 0,
    occupied_since: now,
  });
});

test("C-1114: upgrading keeps existing registrations and starts their retry bookkeeping empty", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-recovery-cleanup-upgrade-"));
  roots.push(root);
  const migrations = join(root, "previous");
  mkdirSync(migrations);
  for (const m of listMigrations(defaultMigrationsDir).filter(
    (m) => m.name !== "check_recovery_cleanup",
  ))
    writeFileSync(
      join(migrations, `${String(m.version).padStart(4, "0")}_${m.name}.sql`),
      m.sql,
    );
  const dbPath = join(root, "state.sqlite");
  const old = fixture(Store.open({ dbPath, migrationsDir: migrations }));
  old.check("failed");
  const registration = old.register();
  old.append("merge_check_finished", {
    attempt_id: "done",
    candidate_sha: "a".repeat(40),
    status: "failed",
  });
  const cleaned = old.append("merge_check_checkout_registered", {
    attempt_id: "done",
    candidate_sha: "a".repeat(40),
    executor_key: "executor",
    binding: {},
  });
  const manual = {
    status: "manual_attention",
    reason: "unverified",
    stage: "registration",
    processes: [],
  } as const;
  for (const [row, result] of [
    [registration.id, manual],
    [cleaned.id, { status: "cleaned", reason: "complete", processes: [] }],
  ] as const)
    old.store.database
      .prepare(
        "UPDATE check_recovery_registrations SET state=?, result=?, evidence_key='e', next_inspection_at='2099-01-01T00:00:00.000Z' WHERE registration_id=?",
      )
      .run(result.status, JSON.stringify(result), row);
  const before = required(old.journal.get(project, registration.id));
  const done = required(old.journal.get(project, cleaned.id));
  stores.splice(stores.indexOf(old.store), 1);
  old.store.close();
  const store = Store.open({ dbPath });
  stores.push(store);
  const journal = new CheckRecoveryJournal(store);
  // A diagnosed-only registration gets one full inspection, keeping its result.
  expect(journal.get(project, registration.id)).toEqual({
    ...before,
    state: "pending",
    next_inspection_at: "",
    retries: 0,
    occupied_since: null,
    escalated_at: null,
  });
  expect(journal.get(project, cleaned.id)).toEqual({
    ...done,
    retries: 0,
    occupied_since: null,
    escalated_at: null,
  });
  expect(
    journal.due(project, "executor", now).map((r) => r.registration_id),
  ).toEqual([registration.id]);
  expect(store.migrate()).toEqual([]);
});
