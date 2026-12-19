import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type Assignment,
  assign,
  createCard,
  createWorkItem,
  MANUAL_ITEM_STALL,
  PROJECT_IDLE_STALL,
  type Runtime,
  requestDecision,
  updateCard,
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

/**
 * Run the replay script over the fixture's database. It starts a separate
 * Node process, so the tests that use it get a longer timeout: a loaded CI
 * shard took over 5 s (C-1040 merge check).
 */
async function replay(
  from: string,
  expect?: string,
  explain: readonly string[] = [],
) {
  // A missed expectation exits 1; the summary line still says why.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      join(import.meta.dirname, "../test-support/quiet-card-replay.mjs"),
      "--db",
      join(required(f.dataDir), "cardigan.db"),
      "--project",
      f.id,
      "--from",
      from,
      "--to",
      f.clock.now(),
      ...(expect ? ["--expect", expect] : []),
      ...explain.flatMap((e) => ["--explain", e]),
    ],
    { cwd: import.meta.dirname },
  ).catch((e: { stdout?: string; stderr?: string }) => {
    if (!e.stdout) throw e;
    return { stdout: e.stdout };
  });
  return stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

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
}, 30_000);

test("C-1023 replay script: SEN-C-876 is still reported after its tester item was made optional and cancelled, and closed cards are never listed", async () => {
  const start = f.clock.now();
  const iso = (ms: number) => new Date(Date.parse(start) + ms).toISOString();
  // A started card cancelled through update_card, which names no closing event.
  const other = f.apply((s, a, p) =>
    createCard(
      s,
      a,
      {
        title: "Dropped",
        goal: "Cancelled before the window",
        acceptance_criteria: ["none"],
        source: { kind: "quote", text: "C-1023" },
        repo: "fixture/repo",
        base_branch: "main",
      },
      p,
    ),
  ).data;
  const otherProducer = required(
    f
      .state()
      .work_items.find((w) => w.card_id === other.id && w.kind === "produce"),
  );
  f.apply((s, a, p) =>
    assign(s, a, { work_item_id: otherProducer.id, role_id: "coder" }, p),
  );
  f.apply((s, a, p) =>
    updateCard(s, a, { card_id: other.id, status: "cancelled" }, p),
  );
  const { manual } = await sen876();
  // The live patrol runs this time, so the replay can be compared with it.
  f.advance(30 * MIN);
  cycle();
  f.advance(30 * MIN);
  cycle();
  // Three and a half hours later PM Ops makes the item optional, then
  // cancels it: the snapshot only has the item as it ended.
  f.advance(150 * MIN);
  f.apply((s, a, p) =>
    updateWorkItem(s, a, { work_item_id: manual.id, required: false }, p),
  );
  f.apply((s, a, p) =>
    updateWorkItem(
      s,
      a,
      { work_item_id: manual.id, status: "cancelled", reason: "replanned" },
      p,
    ),
  );
  expect(f.state().work_items.find((w) => w.id === manual.id)).toMatchObject({
    status: "cancelled",
    required: false,
  });
  // Later still the card waits on its merge confirmation, a blocking
  // decision raised by `system_merge_pending` rather than `decision_requested`.
  const confirmation = f.apply((s, a, p) =>
    requestDecision(
      s,
      a,
      {
        card_id: f.card.id,
        category: "general",
        kind: "choose",
        decider: "human",
        question: "Merge?",
        context: "fixture",
        blocking: true,
        affected_cards: [f.card.id],
        affected_work_items: [],
        options: [{ key: "merge", description: "Merge", impact: "Merged" }],
        recommended: "merge",
        plain_summary: { changed: "合并", impact: "上线", risk: "无" },
      },
      p,
    ),
  ).data;
  f.store.database.exec(
    "UPDATE events SET type = 'system_merge_pending', doc = json_set(doc, '$.type', 'system_merge_pending') WHERE type = 'decision_requested'",
  );
  const from = iso(-10 * MIN);
  const by = iso(35 * MIN);
  const check = (lines: ReturnType<typeof JSON.parse>[], legacy: boolean) => {
    const summary = lines.at(-1).summary;
    expect(summary.expect).toMatchObject({ card: f.card.id, ok: true });
    const hits = lines.filter((l) => l.kind === MANUAL_ITEM_STALL);
    expect(hits[0]).toMatchObject({
      at: iso(30 * MIN),
      card_id: f.card.id,
      work_items: [manual.id],
    });
    expect(hits[0].inferred_required).toEqual(legacy ? [manual.id] : undefined);
    const idle = lines.filter((l) => l.kind === PROJECT_IDLE_STALL);
    expect(idle[0]).toMatchObject({ at: iso(60 * MIN), cards: [f.card.id] });
    for (const l of lines) expect(l.cards ?? []).not.toContain(other.id);
    // The recorded notices match the replay and list no closed card.
    expect(summary.recorded).toMatchObject({
      manual_item_cards: { [f.card.id]: iso(30 * MIN) },
      project_idle: 1,
      closed_cards_listed: [],
      manual_item_only_recorded: [],
      manual_item_only_replayed: [],
    });
    expect(lines.filter((l) => l.recorded).map((l) => l.recorded.kind)).toEqual(
      [MANUAL_ITEM_STALL, PROJECT_IDLE_STALL],
    );
  };
  check(await replay(from, `${f.card.id}@${by}`), false);
  // --explain shows what the rebuilt state held for the card at a moment.
  const [explained] = (
    await replay(from, undefined, [`${f.card.id}@${iso(20 * MIN)}`])
  ).filter((l) => l.explain);
  expect(explained.explain).toMatchObject({
    card: f.card.id,
    decisions: [],
    human_actions: [],
    runs: expect.any(Array),
  });
  expect(
    explained.explain.work_items.find(
      (w: { id: string }) => w.id === manual.id,
    ),
  ).toMatchObject({ required: true, manual_assign: true, status: "todo" });
  const [later] = (
    await replay(from, undefined, [`${f.card.id}@${f.clock.now()}`])
  ).filter((l) => l.explain);
  expect(later.explain.decisions).toEqual([
    expect.objectContaining({ id: confirmation.id, status: "open" }),
  ]);
  // Production's update events predate the recorded `required`.
  f.store.database.exec(
    "UPDATE events SET doc = json_remove(doc, '$.payload.required', '$.payload.previous_required') WHERE type = 'work_item_updated'",
  );
  check(await replay(from, `${f.card.id}@${by}`), true);
}, 30_000);
