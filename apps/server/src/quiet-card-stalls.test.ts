import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type Assignment,
  createWorkItem,
  MANUAL_ITEM_STALL,
  PROJECT_IDLE_STALL,
  type Runtime,
  updateWorkItem,
} from "@cardigan/domain";
import { StandingPmRecovery } from "@cardigan/host";
import { afterEach, beforeEach, expect, test } from "vitest";
import { m3Fixture } from "../test-support/m3-acceptance.js";
import { routeProjectEvents } from "./dispatch-inbox.js";
import { runSystemRules } from "./system-rules.js";

const MIN = 60_000;
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
}
let f: ReturnType<typeof m3Fixture>;
beforeEach(() => {
  f = m3Fixture();
});
afterEach(() => f.close());
const cycle = () => {
  runSystemRules(f.store, f.id, f.clock);
  routeProjectEvents(f.store, f.id, { clock: f.clock });
};
const stalls = (kind: string) =>
  f
    .state()
    .events.filter(
      (e) =>
        e.type === "dispatch_stall_attention" &&
        (e.payload as { kind?: string }).kind === kind,
    );

/** A managed standing PM Ops session with nothing running. */
function pmOps(): Assignment {
  return f.store.uow.run((tx) => {
    const a: Assignment = {
      id: tx.ids.next(f.id, "assignment"),
      scope: "standing",
      standing_mode: "ops",
      role_id: "pm",
      role_version: 1,
      status: "active",
      runtime_state: "idle",
      machine_id: "local",
      runtime_ref: null,
      mcp_token_id: "fixture-pm-ops",
      created_at: f.clock.now(),
    };
    tx.assignments.put(f.id, a);
    return a;
  });
}

/**
 * C-1022 replay of SEN-C-876: the code review passed and the only required
 * step left is a `manual_assign` verifier that PM Ops meant to replace, a
 * plan written only in a comment. Nothing runs and nobody is told.
 */
async function sen876() {
  const pm = pmOps();
  f.start(f.coder);
  const delivery = (await f.delivery()).data;
  const manual = f.apply((s, a, p) =>
    createWorkItem(
      s,
      a,
      {
        card_id: f.card.id,
        title: "Signed build retest",
        kind: "verify",
        role_id: "reviewer",
        required: true,
        target_work_item_id: f.produce.id,
        completion_criteria: ["signed build passes"],
      },
      p,
    ),
  ).data;
  f.apply((s, a, p) =>
    updateWorkItem(s, a, { work_item_id: manual.id, manual_assign: true }, p),
  );
  f.finish(f.coder);
  f.start(f.reviewer);
  f.review(delivery.id);
  f.finish(f.reviewer);
  f.comment();
  // PM coordination starts and announces the delivery once.
  cycle();
  cycle();
  return { pm, delivery, manual };
}

test("C-1022 SEN-C-876: the manual next step reaches PM Ops' queue and standing-pm-stall picks it up", async () => {
  const { pm, delivery, manual } = await sen876();
  const item = f.state().work_items.find((w) => w.id === manual.id);
  expect(item).toMatchObject({ manual_assign: true });
  expect(["todo", "ready"]).toContain(item?.status);
  expect(item?.assignment_id).toBeUndefined();
  expect(
    f
      .state()
      .runs.filter((r) =>
        ["queued", "dispatched", "acked", "running"].includes(r.status),
      ),
  ).toEqual([]);
  // PM Ops has read everything so far: its inbox is empty.
  const quietSince = f.clock.now();
  const read = f.state().events;
  f.store.uow.run((tx) => {
    for (const card of [f.card.id, ""])
      tx.cursors.put(f.id, {
        assignment_id: pm.id,
        card_id: card as typeof f.card.id,
        acked_seq: Math.max(
          0,
          ...read.filter((e) => (e.card_id ?? "") === card).map((e) => e.seq),
        ),
      });
  });
  const recovery = new StandingPmRecovery(
    f.store,
    f.clock,
    {} as Runtime,
    new AbortController().signal,
  );
  expect(recovery.plans(f.state())).toEqual([]);

  f.advance(29 * MIN);
  cycle();
  expect(stalls(MANUAL_ITEM_STALL)).toEqual([]);
  f.advance(MIN);
  cycle();
  const [stall] = stalls(MANUAL_ITEM_STALL);
  expect(stall).toMatchObject({
    card_id: f.card.id,
    payload: {
      work_item_ids: [manual.id],
      delivery_ids: [delivery.id],
      since: quietSince,
    },
  });
  expect(
    f
      .state()
      .timeline.filter(
        (t) =>
          t.card_id === f.card.id &&
          t.author === "system" &&
          t.work_item_id === manual.id &&
          t.body.includes(delivery.id),
      ),
  ).toHaveLength(1);
  // ③ Into PM Ops' queue as a pending notice.
  const notes = f.store
    .listNotifications({ project_id: f.id })
    .filter((n) => n.event_id === stall?.id);
  expect(notes).toMatchObject([
    {
      recipient: { kind: "pm_ops" },
      kind: "run_attention",
      status: "pending",
    },
  ]);
  expect(recovery.notes(f.state(), pm).map((n) => n.id)).toContain(
    notes[0]?.id,
  );
  // PM Ops leaves it unread: the standing PM stall recovery starts on it.
  f.advance(15 * MIN);
  const [plan] = recovery.plans(f.state());
  expect(plan).toMatchObject({
    assignment: { id: pm.id },
    plan: {
      stage: "redeliver",
      card_id: f.card.id,
      notification_ids: [notes[0]?.id],
    },
  });
  // ② The idle project is reported too once 60 minutes pass with no Run.
  f.advance(15 * MIN);
  cycle();
  expect(stalls(PROJECT_IDLE_STALL)[0]?.payload).toMatchObject({
    cards: [f.card.id],
  });
  // The same quiet state is not repeated within two hours.
  f.advance(60 * MIN);
  cycle();
  expect(stalls(MANUAL_ITEM_STALL)).toHaveLength(1);
});

test("C-1022 replay script: rebuilt from the event log, SEN-C-876 is reported 30 minutes after the review", async () => {
  const start = f.clock.now();
  const { delivery, manual } = await sen876();
  // Three quiet hours, as in production; the patrol never ran.
  f.advance(3 * 60 * MIN);
  const dir = required(f.dataDir);
  const by = new Date(Date.parse(start) + 35 * MIN).toISOString();
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      join(import.meta.dirname, "../test-support/quiet-card-replay.mjs"),
      "--db",
      join(dir, "cardigan.db"),
      "--project",
      f.id,
      "--from",
      new Date(Date.parse(start) - 10 * MIN).toISOString(),
      "--to",
      f.clock.now(),
      "--expect",
      `${f.card.id}@${by}`,
    ],
    { cwd: import.meta.dirname },
  );
  const lines = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const summary = lines.at(-1).summary;
  expect(summary.expect).toMatchObject({ card: f.card.id, ok: true });
  const manualHits = lines.filter((l) => l.kind === MANUAL_ITEM_STALL);
  expect(manualHits[0]).toMatchObject({
    at: new Date(Date.parse(start) + 30 * MIN).toISOString(),
    card_id: f.card.id,
    work_items: [manual.id],
    deliveries: [delivery.id],
    repeat: false,
  });
  // Repeated after two more hours of the same state, not before.
  expect(manualHits.map((h) => h.at)).toEqual([
    new Date(Date.parse(start) + 30 * MIN).toISOString(),
    new Date(Date.parse(start) + 150 * MIN).toISOString(),
  ]);
  expect(lines.filter((l) => l.kind === PROJECT_IDLE_STALL)[0]).toMatchObject({
    at: new Date(Date.parse(start) + 60 * MIN).toISOString(),
    cards: [f.card.id],
  });
});
