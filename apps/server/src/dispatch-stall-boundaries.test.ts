import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Assignment,
  abortDispatch,
  acknowledgeRun,
  type CardId,
  dispatchRun,
  finishRun,
  queueRun,
  type Run,
  type Runtime,
  recordDecision,
  requestDecision,
  reviewRunWakeDisposition,
} from "@cardigan/domain";
import {
  armBellReceipt,
  confirmBellWrite,
  HostOpsService,
  launchRun,
  SESSION_RELEASE_HELD,
} from "@cardigan/host";
import { unwrap } from "@cardigan/mcp-server";
import { parseLaunchConfig } from "@cardigan/roles";
import * as herdr from "@cardigan/runtime-herdr";
import { moveNotification, recordNotification } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import { stalledTranscript } from "../test-support/dispatch.js";
import { setup } from "../test-support/dispatch-stalls.js";
import { loopbackFixture } from "../test-support/loopback-retirement.js";
import { Dispatcher } from "./dispatch.js";
import { patrolHostOps } from "./host-ops-patrol.js";

test.each(["pending", "belled"] as const)(
  "C-520#50: an unconsumed %s bell on a 13-hour running Run alerts Ops once, without replacing it",
  async (status) => {
    const f = setup();
    const { assignment: a, card, item } = f.target;
    const run = f.session(a, false);
    f.skipEvents();
    const instruction = f.event(
      "instruction_issued",
      { work_item_id: item.id },
      a,
      card.id,
    );
    const note = f.notes().find((n) => n.event_id === instruction.id);
    if (!note) throw new Error("missing notification");
    if (status === "belled")
      f.store.uow.run(() =>
        moveNotification(
          f.store.database,
          {
            project_id: f.project,
            id: note.id,
            event: "bell",
            patch: { run_id: run.id },
          },
          f.clock.now,
        ),
      );
    f.skipEvents();
    vi.mocked(f.runtime.status).mockResolvedValue({
      ok: true,
      value: { process: "alive", agent: "unknown", observed_seq: 1 },
    });
    const frozen = f.state();
    const dispatcher = new Dispatcher({
      ...f.options,
      harnessActivity: (_p, id) => stalledTranscript(frozen, id),
      inactiveCancelAfterMs: null,
    });
    try {
      f.advance(13 * 60 * 60_000);
      await dispatcher.tick();
      await dispatcher.tick();
      const alerts = f
        .state()
        .events.filter(
          (e) =>
            e.type ===
            (status === "pending" ? "run_inbox_stalled" : "run_inactive"),
        );
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        card_id: card.id,
        payload: {
          run_id: run.id,
          assignment_id: a.id,
          ...(status === "pending"
            ? { notification_ids: expect.arrayContaining([note.id]) }
            : { reason: "mcp_inactivity" }),
        },
      });
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter(
            (n) =>
              n.event_id === alerts[0]?.id && n.recipient.kind === "pm_ops",
          ),
      ).toMatchObject([{ recipient: { kind: "pm_ops" } }]);
      expect(
        (await f.view()).dispatch_stalls.filter(
          (s) => s.assignment_id === a.id,
        ),
      ).toMatchObject([
        {
          kind: "running_wait",
          restart_blocked: "client_execution_unconfirmed",
          can_restart: false,
        },
      ]);
      await expect(f.restart(a, instruction.id)).rejects.toThrow();
      expect(f.notes().find((n) => n.id === note.id)).toMatchObject({
        status,
        ...(status === "belled" ? { run_id: run.id } : {}),
      });
      expect(f.latest()).toMatchObject({ id: run.id, status: "running" });
      expect(f.runtime.release).not.toHaveBeenCalled();
    } finally {
      await dispatcher.close();
    }
  },
);

test("an instruction ACKed by the original Run is consumed only on its own card stream", async () => {
  const f = setup();
  f.ownTerminals();
  const { assignment: a, card, item } = f.target;
  const run = f.session(a, false);
  f.advance(300_000);
  const issued = () =>
    f.event("instruction_issued", { work_item_id: item.id }, a, card.id);
  const read = issued();
  unwrap(
    f.store.ackEvents({
      project_id: f.project,
      assignment_id: a.id,
      card_id: card.id,
      up_to_seq: read.seq,
    }),
  );
  const unread = issued();
  // Neither a higher project cursor nor another assignee's card cursor consumes this instruction.
  f.store.uow.run((tx) => {
    tx.cursors.put(f.project, {
      assignment_id: a.id,
      card_id: "" as CardId,
      acked_seq: unread.seq,
    });
    tx.cursors.put(f.project, {
      assignment_id: f.ops.id,
      card_id: card.id,
      acked_seq: unread.seq,
    });
  });
  f.apply(
    (s, actor, p) =>
      finishRun(
        s,
        actor,
        { run_id: run.id, outcome: "completed", summary: "fixture" },
        p,
      ),
    f.actorFor(a),
  );
  f.advance(900_000);
  expect(
    (await f.view()).dispatch_stalls.filter(
      (s) => s.kind === "owner_not_woken",
    ),
  ).toMatchObject([{ cause_id: unread.id, can_restart: true }]);
  await expect(f.restart(a, read.id)).rejects.toThrow();
  expect(f.runtime.release).not.toHaveBeenCalled();
});

function reviewerFixture(machine_id = "local") {
  const f = setup(machine_id);
  const { card } = f.target;
  const run_id = f.latest().id;
  const { a, item } = f.store.uow.run((tx) => {
    const item = tx.work_items
      .list(f.project)
      .find(
        (w) =>
          w.card_id === card.id &&
          w.kind === "verify" &&
          w.role_id === "reviewer",
      );
    if (item?.kind !== "verify") throw new Error("missing verifier");
    const id = tx.ids.next(f.project, "assignment");
    const owner: Assignment = {
      ...f.target.assignment,
      id,
      scope: "work_item",
      role_id: item.role_id,
      work_item_id: item.id,
    };
    const a = {
      ...owner,
      runtime_state: "idle" as const,
      runtime_ref: f.refFor(owner),
    };
    tx.assignments.put(f.project, a);
    tx.work_items.put(f.project, {
      ...item,
      status: "in_progress",
      assignment_id: id,
    });
    tx.deliveries.put(f.project, {
      id: tx.ids.next(f.project, "delivery"),
      work_item_id: f.target.item.id,
      run_id,
      kind: "code",
      summary: "fixture",
      subject: { kind: "git_head", value: "b".repeat(40) },
      status: "submitted",
      requested_verifiers: [item.id],
      known_gaps: [],
      evidence: [],
      attachments: [],
    });
    return { a, item };
  });
  const tree = join(f.dataDir, "agent", "worktrees", f.project, a.id);
  const parent = join(f.dataDir, "agent", "builds", f.project);
  const build = join(parent, a.id);
  mkdirSync(tree, { recursive: true });
  mkdirSync(parent, { recursive: true });
  execFileSync("git", ["init", "-q", tree]);
  f.store.uow.run((tx) => {
    const role = tx.roles.get(f.project, {
      role_id: a.role_id,
      role_version: a.role_version,
    });
    const owner = tx.assignments.get(f.project, a.id);
    if (!role || !owner) throw new Error("Missing owner");
    tx.roles.put(f.project, { ...role, worktree: "readonly" });
    tx.assignments.put(f.project, {
      ...owner,
      worktree_path: tree,
      base_sha: "b".repeat(40),
    });
  });
  return { f, a, card, item, tree, parent, build };
}

test("a cleaned verifier build allows recovery; an existing unreadable checkout, link or dirty work blocks it", async () => {
  const { f, a, card, item, tree, parent, build } = reviewerFixture();
  f.ownTerminals();
  f.advance(1);
  const e = f.event(
    "instruction_issued",
    { work_item_id: item.id },
    undefined,
    card.id,
  );
  f.advance(610_000);
  const row = async () => (await f.view()).dispatch_stalls[0];
  symlinkSync(join(parent, "absent"), build);
  expect(await row()).toMatchObject({
    workspace: "unknown",
    can_restart: false,
  });
  rmSync(build);
  mkdirSync(build);
  expect(await row()).toMatchObject({
    workspace: "unknown",
    can_restart: false,
  });
  execFileSync("git", ["init", "-q", build]);
  writeFileSync(join(build, "change"), "keep");
  expect(await row()).toMatchObject({ workspace: "dirty", can_restart: false });
  rmSync(build, { recursive: true });
  writeFileSync(join(tree, "change"), "keep");
  expect(await row()).toMatchObject({ workspace: "dirty", can_restart: false });
  rmSync(join(tree, "change"));
  expect(await row()).toMatchObject({ workspace: "clean", can_restart: true });
  await f.restart(a, e.id);
  await f.service.tick();
  // Same guards as turn recovery: one owner-bound idle stop, never by address.
  await vi.waitFor(() => expect(f.runtime.retire_idle).toHaveBeenCalledOnce());
  expect(f.runtime.release).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(
      f.state().events.filter((v) => v.type === "host_ops_action_finished"),
    ).toMatchObject([{ payload: { assignment_id: a.id } }]),
  );
});

test.each(["unowned", "busy", "finished_without_kernel_proof"] as const)(
  "an ordinary instruction stall without owner and exit proof stays read-only for Ops (%s)",
  async (mode) => {
    const { f, a, card, item } = reviewerFixture();
    f.ownTerminals();
    if (mode === "unowned") delete f.runtime.observe_retirement;
    if (mode === "busy") f.working.add(f.refFor(a).terminal_ref);
    if (mode === "finished_without_kernel_proof")
      // The terminal row finished; no launch receipt or registered group.
      f.runtime.observe_retirement = vi.fn(async () => ({
        ok: true as const,
        value: "exited" as const,
      }));
    f.advance(1);
    const e = f.event(
      "instruction_issued",
      { work_item_id: item.id },
      undefined,
      card.id,
    );
    f.advance(610_000);
    expect((await f.view()).dispatch_stalls[0]).toMatchObject({
      can_restart: false,
      terminal_owner:
        mode === "unowned" || mode === "busy" ? "unconfirmed" : "confirmed",
    });
    await expect(f.restart(a, e.id)).rejects.toMatchObject({
      code: "stale_target",
    });
    await f.service.tick();
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(f.runtime.retire_idle).not.toHaveBeenCalled();
  },
);

function endedReviewer(discussWhileWaiting = false, machine_id = "local") {
  const fixture = reviewerFixture(machine_id);
  return endReviewerTurn(
    fixture,
    fixture.f.session(fixture.a, false),
    discussWhileWaiting,
  );
}
function endReviewerTurn(
  { f, a, card, item, tree }: ReturnType<typeof reviewerFixture>,
  run: Run,
  discussWhileWaiting = false,
) {
  const q = f.apply((state, actor, ports) =>
    requestDecision(
      state,
      actor,
      {
        kind: "choose",
        category: "general",
        decider: "human",
        plain_summary: {
          changed: "等待继续审核",
          impact: "恢复审核",
          risk: "无",
        },
        question: "恢复审核？",
        context: "fixture",
        blocking: true,
        card_id: card.id,
        affected_cards: [card.id],
        affected_work_items: [item.id],
        options: [{ key: "go", description: "继续", impact: "恢复审核" }],
        recommended: "go",
      },
      ports,
    ),
  );
  f.advance(1);
  if (discussWhileWaiting) {
    const notice = f.event(
      "instruction_issued",
      { work_item_id: item.id },
      a,
      card.id,
    );
    f.skipEvents();
    return { f, a, card, item, notice, tree, run };
  }
  f.apply((state, actor, ports) =>
    recordDecision(
      state,
      actor,
      {
        decision_id: q.id,
        option: "go",
        rationale: "fixture",
        raw_quote: "go",
      },
      ports,
    ),
  );
  // This incident has no in-flight Run; retire any prequeued follow-up.
  const queued = f
    .state()
    .runs.find((r) => r.assignment_id === a.id && r.status === "queued");
  if (queued)
    f.apply((s, actor, p) =>
      abortDispatch(s, actor, { run_id: queued.id, reason: "fixture" }, p),
    );
  const notice = f
    .state()
    .events.find(
      (e) =>
        e.type === "decision_resolved" &&
        (e.payload as { decision_id: string }).decision_id === q.id,
    );
  if (!notice) throw new Error("missing resolved decision");
  f.store.uow.run(() =>
    recordNotification(f.store.database, {
      project_id: f.project,
      event_id: notice.id,
      seq: notice.seq,
      card_id: card.id,
      at: f.clock.now(),
      kind: "assignment",
      recipient: { kind: "assignment", assignment_id: a.id },
    }),
  );
  f.skipEvents();
  return { f, a, card, item, notice, tree, run };
}

test("H-192: a clean reviewer on a bound loopback SSH terminal recovers once from worker-side evidence", async () => {
  const fixture = reviewerFixture();
  const { f, a, card, tree } = fixture;
  f.store.uow.run((tx) =>
    tx.cards.put(f.project, { ...card, flow_version: 5 }),
  );
  const queue = () =>
    f.apply((s, actor, p) =>
      queueRun(
        s,
        actor,
        {
          assignment_id: a.id,
          model: "fixture-model",
          agent_cli_version: "fixture",
        },
        p,
      ),
    );
  const start = (run: Run) =>
    f.apply(
      (s, actor, p) => acknowledgeRun(s, actor, { run_id: run.id }, p),
      f.actorFor(a),
    );
  const worker = await loopbackFixture(f.dataDir, f.project, a.id);
  const { agentRoot } = worker.execution;
  for (const path of [
    agentRoot,
    ...["worktrees", "builds"].flatMap((area) => [
      join(agentRoot, area),
      join(agentRoot, area, f.project),
    ]),
  ])
    chmodSync(path, 0o2750);
  const launch = await launchRun(
    {
      store: f.store,
      runtime: worker.runtime,
      execution: worker.execution,
      clock: f.clock,
      dataDir: f.dataDir,
      mcpUrl: "http://localhost/mcp",
      launch: {
        config: parseLaunchConfig({
          profiles: { fixture: { harness: "pi", model: "fixture-model" } },
        }),
        secrets: {},
      },
    },
    {
      project: f.project,
      assignment_id: a.id,
      run: queue(),
      actor: { kind: "system", project_id: f.project },
      worktree: { path: tree, base_sha: "b".repeat(40) },
    },
  );
  expect(launch.runtime_ref.launch_generation).toBeUndefined();
  expect(launch.run.recovery_policy).toBeUndefined();
  expect(launch.run.recovery_runtime).toBeUndefined();
  expect(worker.labels).toEqual({
    cardigan: "1",
    project: f.project,
    assignment: a.id,
    run: launch.run.id,
  });
  expect(launch.run.bell_delivery?.runtime_ref).toEqual(launch.runtime_ref);
  start(launch.run);
  f.apply(
    (s, actor, p) =>
      finishRun(
        s,
        actor,
        { run_id: launch.run.id, outcome: "completed", summary: "fixture" },
        p,
      ),
    f.actorFor(a),
  );
  // The decision ends a later Run that reused this terminal, not its creating Run.
  f.advance(1000);
  const reused = queue();
  f.apply((s, actor, p) => dispatchRun(s, actor, { run_id: reused.id }, p));
  expect(
    armBellReceipt(f.store, f.project, reused.id, launch.runtime_ref, card.id),
  ).toBe(true);
  confirmBellWrite(f.store, f.project, reused.id, f.clock.now());
  start(reused);
  const { notice } = endReviewerTurn(fixture, reused);
  f.runtime.observe_retirement = worker.runtime.observe_retirement.bind(
    worker.runtime,
  );
  f.runtime.retire_idle = worker.runtime.retire_idle.bind(worker.runtime);
  vi.mocked(f.runtime.status).mockImplementation(
    worker.runtime.status.bind(worker.runtime),
  );
  const dispatcher = new Dispatcher(f.options);
  try {
    await dispatcher.tick();
    f.advance(600000);
    await dispatcher.tick();
    const row = async () =>
      (await f.view()).dispatch_stalls.find((s) => s.assignment_id === a.id);
    for (const evidence of [
      "conflict",
      "wrong-run",
      "unexpected-generation",
      "busy",
      "incomplete",
    ]) {
      worker.sample(evidence);
      expect(await row()).toMatchObject({
        workspace: "clean",
        can_restart: false,
      });
      await f.service.tick();
      f.advance(30_000);
    }
    expect(worker.signals).toEqual([]);
    worker.sample("matched");
    writeFileSync(join(tree, "pending-review"), "keep");
    expect(await row()).toMatchObject({
      terminal_owner: "confirmed",
      workspace: "dirty",
      can_restart: false,
    });
    await f.service.tick();
    expect(worker.signals).toEqual([]);
    rmSync(join(tree, "pending-review"));
    f.advance(30_000);
    expect(await row()).toMatchObject({
      workspace: "clean",
      process_state: "alive",
      terminal_owner: "confirmed",
      can_restart: true,
    });
    await vi.waitFor(
      async () => {
        await f.service.tick();
        expect(
          f.state().events.filter((e) => e.type === "host_ops_action_finished"),
        ).toHaveLength(1);
      },
      { timeout: 10000 },
    );
    await f.service.tick();
    await dispatcher.tick();
    await f.service.tick();
    await dispatcher.tick();
    expect(worker.signals).toEqual(["TERM"]);
    expect(f.runtime.release).not.toHaveBeenCalled();
    const notes = f.store
      .listNotifications({ project_id: f.project, assignment_id: a.id })
      .filter((n) => n.event_id === notice.id);
    expect(notes).toMatchObject([{ status: "belled" }]);
    expect(
      f
        .state()
        .runs.filter(
          (r) =>
            r.assignment_id === a.id &&
            r.id !== launch.run.id &&
            r.id !== reused.id &&
            r.status !== "cancelled",
        ),
    ).toMatchObject([{ id: notes[0]?.run_id }]);
  } finally {
    await dispatcher.close();
  }
}, 20000);

test.each(["before request", "before signal", "after signal"])(
  "ordinary restart respects a reviewer pause %s",
  async (when) => {
    const { f, a, item } = endedReviewer(when === "before request");
    const request = () =>
      f.service.tools.execute(f.context, "host_ops_restart_assignment", {
        target_id: a.id,
        reason: "fixture",
        idempotency_key: "plain-restart",
      });
    const pause = () =>
      f.store.uow.run((tx) => {
        const w = tx.work_items.get(f.project, item.id);
        if (!w) throw new Error("missing verifier");
        tx.work_items.put(f.project, { ...w, status: "waiting_decision" });
      });
    if (when === "before request") {
      await expect(request()).rejects.toThrow(/等待拍板/);
      expect(
        f.state().events.some((e) => e.type === "host_ops_action_taken"),
      ).toBe(false);
    } else {
      await request();
      if (when === "before signal") pause();
      else {
        const release = vi.mocked(f.runtime.release).getMockImplementation();
        if (!release) throw new Error("missing release");
        vi.mocked(f.runtime.release).mockImplementationOnce(async (...args) => {
          pause();
          return release(...args);
        });
      }
      await f.service.tick();
      expect(
        f.state().events.filter((e) => e.type === "host_ops_action_finished"),
      ).toMatchObject([
        {
          payload: {
            result:
              when === "before signal"
                ? "withdrawn_review_wait"
                : "stopped_without_restart",
          },
        },
      ]);
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          ),
      ).toHaveLength(0);
      expect(f.state().work_items.find((w) => w.id === item.id)?.status).toBe(
        "waiting_decision",
      );
    }
    expect(f.runtime.release).toHaveBeenCalledTimes(
      when === "after signal" ? 1 : 0,
    );
  },
);

test("a paused reviewer's directed instruction recovers on independently proven local exit, not on an offline core alone", async () => {
  const { f, a, item, run, notice } = endedReviewer(true);
  const ref = f.store.uow.run((tx) => {
    const owner = tx.assignments.get(f.project, a.id),
      w = tx.work_items.get(f.project, item.id);
    if (!owner?.runtime_ref || !w) throw new Error("missing reviewer");
    const ref = {
      ...owner.runtime_ref,
      local_process_receipt: "fixture-receipt",
    };
    tx.assignments.put(f.project, { ...owner, runtime_ref: ref });
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, run.id)!,
      recovery_runtime: ref,
    });
    expect(w.status).toBe("waiting_decision");
    return ref;
  });
  const missing = {
    ok: false,
    error: { code: "runtime_unavailable", message: "offline" },
  } as const;
  vi.mocked(f.runtime.status).mockResolvedValue(missing);
  f.runtime.observe_retirement = vi.fn(async () => missing);
  const proof = vi.fn(async () => ({ ok: true as const, value: false }));
  f.runtime.confirm_local_exit = proof;
  const dispatcher = new Dispatcher(f.options);
  try {
    await dispatcher.tick();
    f.advance(600000);
    await dispatcher.tick();
    const row = async () =>
      (await f.view()).dispatch_stalls.find((s) => s.assignment_id === a.id);
    expect(await row()).toMatchObject({
      can_restart: false,
      terminal_owner: "unconfirmed",
    });
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(
        f.state().events.filter((e) => e.type === "bell_turn_recovery_failed"),
      ).toHaveLength(1);
    });
    await f.service.tick();
    expect(
      f
        .state()
        .events.filter(
          (e) =>
            e.type === "host_ops_action_taken" &&
            (e.payload as { assignment_id?: string }).assignment_id === a.id,
        ),
    ).toHaveLength(0);
    // C-573: an outstanding failure that nobody picked up is not a recovery.
    f.advance(15 * 60_000);
    await vi.waitFor(async () => {
      await f.service.tick();
      const escalation = f
        .state()
        .events.filter(
          (e) =>
            e.type === "dispatch_stall_handoff_overdue" &&
            (e.payload as { assignment_id: string }).assignment_id === a.id,
        );
      expect(escalation).toHaveLength(1);
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter((n) => n.event_id === escalation[0]?.id),
      ).toMatchObject([{ recipient: { kind: "pm_office" } }]);
    });
    expect(f.runtime.release).not.toHaveBeenCalled();
    f.advance(30_000); // Next scheduled patrol, same outstanding notice.
    proof.mockResolvedValue({ ok: true, value: true });
    expect(await row()).toMatchObject({
      can_restart: true,
      terminal_owner: "confirmed",
      process_state: "exited",
    });
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(
        f
          .state()
          .events.some(
            (e) =>
              e.type === "host_ops_action_finished" &&
              (e.payload as { assignment_id?: string }).assignment_id === a.id,
          ),
      ).toBe(true);
    });
    expect(
      f.state().events.filter((e) => e.type === "bell_turn_recovery_failed"),
    ).toHaveLength(1);
    expect(
      f
        .state()
        .events.filter(
          (e) =>
            e.type === "host_ops_action_taken" &&
            (e.payload as { assignment_id?: string }).assignment_id === a.id,
        ),
    ).toHaveLength(1);
    expect(proof).toHaveBeenCalledWith(ref, {
      project_id: f.project,
      assignment_id: a.id,
    });
    expect(f.runtime.release).not.toHaveBeenCalled();
    await dispatcher.tick();
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id)?.status,
    ).toBe("belled");
    expect(f.state().work_items.find((w) => w.id === item.id)?.status).toBe(
      "waiting_decision",
    );
  } finally {
    await dispatcher.close();
  }
});

test.each(["dirty", "unknown"])(
  "an exact missing terminal cannot start a notice-only Run on a %s workspace",
  async (workspace) => {
    const { f, a, card, item, tree } = endedReviewer();
    // The old decision's cancelled queue is unrelated to this fresh instruction.
    f.store.uow.run(() => {
      for (const n of f.store.listNotifications({
        project_id: f.project,
        assignment_id: a.id,
        status: "pending",
      }))
        moveNotification(
          f.store.database,
          { project_id: f.project, id: n.id, event: "ack" },
          f.clock.now,
        );
    });
    const notice = f.event(
      "instruction_issued",
      { work_item_id: item.id },
      a,
      card.id,
    );
    const original = () =>
      f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id);
    const missing = {
      ok: false,
      error: { code: "runtime_not_found", message: "missing" },
    } as const;
    vi.mocked(f.runtime.status).mockResolvedValue(missing);
    f.runtime.observe_retirement = vi.fn(async () => missing);
    if (workspace === "dirty") writeFileSync(join(tree, "keep"), "original");
    else rmSync(join(tree, ".git"), { recursive: true });
    const d = new Dispatcher(f.options);
    try {
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          ),
      ).toHaveLength(0);
      await d.tick();
      expect(f.options.startRun).not.toHaveBeenCalled();
      expect(original()?.status).toBe("pending");
      f.advance(600000);
      await d.tick();
      await vi.waitFor(async () => {
        await f.service.tick();
        expect(
          f
            .state()
            .events.filter((e) => e.type === "bell_turn_recovery_failed"),
        ).toMatchObject([{ payload: { workspace } }]);
      });
      const failure = f
        .state()
        .events.find((e) => e.type === "bell_turn_recovery_failed");
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter((n) => n.event_id === failure?.id)
          .map((n) => n.recipient),
      ).toEqual([{ kind: "pm_ops" }]);
      expect(original()).toMatchObject({ status: "pending", attempts: 0 });
      expect(f.options.startRun).not.toHaveBeenCalled();
      expect(f.runtime.release).not.toHaveBeenCalled();
      expect(f.state().human_actions).toHaveLength(0);
    } finally {
      await d.close();
    }
  },
);

test("an existing queued successor is preserved when both the snapshot and exact terminal row are missing", async () => {
  const { f, a, notice } = endedReviewer();
  const successor = f.apply((state, actor, ports) =>
    queueRun(
      state,
      actor,
      {
        assignment_id: a.id,
        model: "fixture",
        agent_cli_version: "fixture",
      },
      ports,
    ),
  );
  const missing = {
    ok: false,
    error: { code: "runtime_not_found", message: "missing" },
  } as const;
  vi.mocked(f.runtime.status).mockResolvedValue(missing);
  f.runtime.observe_retirement = vi.fn(async () => missing);
  const dispatcher = new Dispatcher(f.options);
  try {
    await dispatcher.tick();
    // Repo-backed replacements require the patrol's workspace preflight.
    expect(f.options.startRun).not.toHaveBeenCalled();
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(f.state().runs.find((r) => r.id === successor.id)?.status).toBe(
      "queued",
    );
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id)?.status,
    ).toBe("pending");
  } finally {
    await dispatcher.close();
  }
});

test.each([
  "automatic",
  "tool",
  "dirty",
  "owner_mismatch",
  "lost_observation",
  "in_flight",
  "queued_successor",
  "stop_refused",
  "dirty_in_slot",
  "dirty_at_exit",
  "exit_unconfirmed",
] as const)("C-554: overdue reviewer bell (%s)", async (mode) => {
  const { f, a, notice, tree, run } = endedReviewer();
  let exited = false;
  vi.mocked(f.runtime.status).mockResolvedValue({
    ok: true,
    value: { process: "alive", agent: "unknown", observed_seq: 1 },
  });
  f.runtime.observe_retirement = vi.fn(async (ref, owner) => {
    if (
      mode === "owner_mismatch" ||
      owner.project_id !== f.project ||
      owner.assignment_id !== a.id ||
      ref.terminal_ref !== a.runtime_ref?.terminal_ref
    )
      return {
        ok: false as const,
        error: {
          code: "runtime_conflict" as const,
          message: "identity changed",
        },
      };
    return {
      ok: true as const,
      value: exited ? ("exited" as const) : ("alive" as const),
    };
  });
  const signaled = vi.fn();
  f.runtime.retire_idle = vi.fn(async (_ref, opts) => {
    if (mode === "stop_refused")
      return {
        ok: true,
        value: {
          outcome: "withdrawn",
          evidence: { stage: "confirm", reason: "terminal_busy" },
        },
      };
    if (!opts.system_finished_turn) throw new Error("missing system turn");
    if (mode === "dirty_at_exit") {
      writeFileSync(join(tree, "keep"), "original");
      exited = true; // The old terminal exited by itself, without a stop.
      return {
        ok: true,
        value: { outcome: "exited", process_group_exited: true },
      };
    }
    if (mode === "dirty_in_slot") {
      writeFileSync(join(tree, "keep"), "original");
      expect(opts.before_signal()).toBe(false); // No cached authorization.
      expect(await opts.workspace_preflight()).toBe(false);
      expect(opts.before_signal()).toBe(false);
      return {
        ok: true,
        value: {
          outcome: "withdrawn",
          evidence: { stage: "TERM", reason: "guard_changed" },
        },
      };
    }
    expect(await opts.workspace_preflight()).toBe(true);
    expect(opts.before_signal()).toBe(true);
    signaled();
    exited = mode !== "exit_unconfirmed";
    return exited
      ? { ok: true, value: { outcome: "exited", process_group_exited: true } }
      : {
          ok: true,
          value: {
            outcome: "timeout",
            evidence: { stage: "TERM", reason: "still_live" },
          },
        };
  });
  const dispatcher = new Dispatcher(f.options);
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  try {
    await dispatcher.tick();
    if (mode === "lost_observation") {
      vi.mocked(f.runtime.status).mockResolvedValue({
        ok: false,
        error: { code: "runtime_unavailable", message: "Lost" },
      });
      delete f.runtime.observe_retirement;
    }
    f.advance(599999);
    await dispatcher.tick();
    expect(events("bell_turn_recovery_due")).toHaveLength(0);
    f.advance(1);
    await dispatcher.tick();
    await dispatcher.tick();
    expect(events("bell_turn_recovery_due")).toMatchObject([
      {
        payload: {
          run_id: run.id,
          activity_source:
            mode === "lost_observation"
              ? "runtime_unavailable"
              : "alive/unknown",
        },
      },
    ]);
    const cause = events("bell_turn_recovery_due")[0]?.id as string;
    if (mode === "dirty") writeFileSync(join(tree, "keep"), "original");
    const next =
      mode === "in_flight" || mode === "queued_successor"
        ? f.apply((state, actor, p) =>
            queueRun(
              state,
              actor,
              {
                assignment_id: a.id,
                model: "fixture",
                agent_cli_version: "fixture",
              },
              p,
            ),
          )
        : undefined;
    if (next && mode === "in_flight")
      f.store.uow.run((tx) =>
        tx.runs.put(f.project, { ...next, recovery_runtime: f.refFor(a) }),
      );
    const safe = [
      "automatic",
      "queued_successor",
      "tool",
      "exit_unconfirmed",
      "stop_refused",
      "dirty_in_slot",
      "dirty_at_exit",
    ].includes(mode);
    const row = (await f.view()).dispatch_stalls.find(
      (s) => s.cause_id === cause,
    );
    expect(row).toMatchObject({ can_restart: safe });
    if (mode === "tool") await f.restart(a, cause);
    await f.service.tick();
    if (["stop_refused", "dirty_in_slot", "dirty_at_exit"].includes(mode)) {
      await vi.waitFor(async () => {
        await f.service.tick();
        expect(events("host_ops_action_finished")).toMatchObject([
          {
            payload: {
              result: "withdrawn_stall_changed",
              reason:
                mode === "stop_refused" ? "terminal_busy" : "workspace=dirty",
            },
          },
        ]);
      });
      const id = events("host_ops_action_finished")[0]?.id;
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter((n) => n.event_id === id)
          .map((n) => n.recipient),
      ).toEqual([{ kind: "pm_ops" }]);
      expect(signaled).not.toHaveBeenCalled();
      expect(f.options.startRun).not.toHaveBeenCalled();
      expect(
        f.store
          .listNotifications({ project_id: f.project, assignment_id: a.id })
          .find((n) => n.event_id === notice.id)?.status,
      ).toBe("pending");
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          ),
      ).toHaveLength(0);
      expect(events("host_ops_action_deferred")).not.toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            reason: "automatic_context_stop_started",
          }),
        }),
      );
    } else if (safe) {
      await vi.waitFor(async () => {
        await f.service.tick();
        expect(signaled).toHaveBeenCalledTimes(1);
      });
      if (mode === "exit_unconfirmed") {
        await vi.waitFor(() =>
          expect(events("host_ops_action_deferred")).toContainEqual(
            expect.objectContaining({
              payload: expect.objectContaining({
                notify_pm: true,
                reason: "terminal_exit_unconfirmed",
              }),
            }),
          ),
        );
        expect(events("host_ops_action_finished")).toHaveLength(0);
      } else {
        await vi.waitFor(() =>
          expect(events("host_ops_action_finished")).toHaveLength(1),
        );
        expect(events("host_ops_action_taken")).toMatchObject([
          {
            actor: { kind: mode === "tool" ? "assignment" : "system" },
            payload: { assignment_id: a.id, system_finished_run_id: run.id },
          },
        ]);
        await dispatcher.tick();
        const original = f.store
          .listNotifications({ project_id: f.project, assignment_id: a.id })
          .find((n) => n.event_id === notice.id);
        expect(original).toMatchObject({ status: "belled", seq: notice.seq });
        expect(original?.run_id).not.toBe(run.id);
        if (next) expect(original?.run_id).toBe(next.id);
      }
    } else {
      await vi.waitFor(() =>
        expect(events("bell_turn_recovery_failed")).toHaveLength(1),
      );
      const failure = events("bell_turn_recovery_failed")[0];
      expect(failure?.payload).toMatchObject(
        mode === "dirty"
          ? { workspace: "dirty" }
          : mode === "in_flight"
            ? { restart_blocked: "unfinished_run" }
            : { terminal_owner: "unconfirmed" },
      );
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter((n) => n.event_id === failure?.id)
          .map((n) => n.recipient),
      ).toEqual([{ kind: "pm_ops" }]);
      expect(f.runtime.release).not.toHaveBeenCalled();
    }
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(f.state().human_actions).toHaveLength(0);
  } finally {
    await dispatcher.close();
  }
});

test.each(["timeout", "refused"] as const)(
  "standing PM Ops keeps the original notice and reports %s to Office",
  async (outcome) => {
    vi.stubEnv("CARDIGAN_DISPATCH_STALL_MS", "600000");
    const f = setup();
    const pm = { ...f.pm(), standing_mode: "ops" as const };
    f.store.uow.run((tx) => {
      tx.assignments.put(f.project, pm);
      const role = tx.roles.get(f.project, {
        role_id: pm.role_id,
        role_version: pm.role_version,
      });
      if (!role) throw new Error("Missing PM");
      tx.roles.put(f.project, {
        ...role,
        allowed_tools: [...role.allowed_tools, "request_decision"],
      });
    });
    const run = f.session(pm, false);
    f.apply(
      (s, actor, ports) =>
        requestDecision(
          s,
          actor,
          {
            kind: "choose",
            decider: "human",
            category: "general",
            blocking: true,
            question: "Continue?",
            context: "fixture",
            options: [{ key: "go", description: "Continue", impact: "Resume" }],
            recommended: "go",
            affected_cards: [],
            affected_work_items: [],
            plain_summary: { changed: "等待确认", impact: "暂停", risk: "无" },
          },
          ports,
        ),
      f.actorFor(pm),
    );
    expect(f.state().runs.find((r) => r.id === run.id)?.outcome).toBe(
      "blocked",
    );
    f.skipEvents();
    const notice = f.event("fixture", {}, pm);
    const original = () =>
      f.store
        .listNotifications({ project_id: f.project, assignment_id: pm.id })
        .find((n) => n.event_id === notice.id);
    f.runtime.observe_retirement = async () => ({ ok: true, value: "alive" });
    vi.mocked(f.runtime.status).mockResolvedValue({
      ok: true,
      value: { process: "alive", agent: "unknown", observed_seq: 1 },
    });
    const signal = vi.fn();
    f.runtime.retire_idle = vi.fn(async (_ref, opts) => {
      if (outcome === "refused")
        return {
          ok: true,
          value: {
            outcome: "withdrawn",
            evidence: { stage: "confirm", reason: "terminal_busy" },
          },
        };
      if (!opts.system_finished_turn) throw new Error("missing system turn");
      expect(await opts.workspace_preflight()).toBe(true);
      expect(opts.before_signal()).toBe(true);
      signal();
      return {
        ok: true,
        value: {
          outcome: "timeout",
          evidence: { stage: "TERM", reason: "still_live" },
        },
      };
    });
    const d = new Dispatcher(f.options);
    try {
      // Notification age is already past the standing deadline at the very first deferral.
      f.advance(610000);
      await d.tick();
      expect(original()?.status).toBe("pending");
      f.advance(600000);
      await d.tick();
      expect(original()?.status).toBe("pending");
      expect(
        f.state().events.filter((e) => e.type === "standing_inbox_stalled"),
      ).toEqual([]);
      expect(
        f.state().events.filter((e) => e.type === "bell_turn_recovery_due"),
      ).toHaveLength(1);
      const failure = () =>
        f
          .state()
          .events.find((e) =>
            outcome === "timeout"
              ? e.type === "host_ops_action_deferred" &&
                (e.payload as { notify_pm?: boolean }).notify_pm
              : e.type === "host_ops_action_finished" &&
                (e.payload as { reason?: string }).reason === "terminal_busy",
          );
      await vi.waitFor(async () => {
        await f.service.tick();
        expect(failure()).toBeDefined();
      });
      expect(
        f.store
          .listNotifications({ project_id: f.project })
          .filter((n) => n.event_id === failure()?.id)
          .map((n) => n.recipient),
      ).toEqual([{ kind: "pm_office" }]);
      f.advance(900000);
      await f.service.tick();
      expect(signal).toHaveBeenCalledTimes(outcome === "timeout" ? 1 : 0);
      expect(f.runtime.release).not.toHaveBeenCalled();
      expect(f.state().human_actions).toHaveLength(0);
    } finally {
      await d.close();
    }
  },
);

test("synthetic review handoff: reading the bell is not a restart; safe fresh evidence recovers its original assignment once", async () => {
  const { f, a, card, notice } = endedReviewer();
  const ref = f.refFor(a);
  f.working.add(ref.terminal_ref);
  const execute = vi.spyOn(f.service.tools, "execute");
  const dispatcher = new Dispatcher(f.options);
  try {
    await dispatcher.tick();
    f.advance(600000);
    await dispatcher.tick();
    const handoff = f
      .state()
      .events.find(
        (e) =>
          e.type === "bell_turn_recovery_due" &&
          (e.payload as { assignment_id?: string }).assignment_id === a.id,
      );
    expect(handoff).toMatchObject({
      payload: {
        reason: "system_finished_turn",
        activity_source: "alive/working",
      },
    });
    if (!handoff || handoff.card_id !== card.id)
      throw new Error("missing review handoff on the original card");
    const [note] = f.store
      .listNotifications({ project_id: f.project, assignment_id: a.id })
      .filter((n) => n.event_id === notice.id);
    if (!note) throw new Error("missing original notification");
    expect(note.status).toBe("pending");
    unwrap(
      f.store.ackEvents({
        project_id: f.project,
        assignment_id: f.ops.id,
        card_id: handoff.card_id,
        up_to_seq: handoff.seq,
      }),
    );
    const row = async () =>
      (await f.view()).dispatch_stalls.find(
        (s) => s.assignment_id === a.id && s.handoff_event_id === handoff.id,
      );
    expect(await row()).toMatchObject({
      cause_id: handoff.id,
      workspace: "clean",
      can_restart: false,
    });
    expect(
      f.state().events.some((e) => e.type === "host_ops_action_taken"),
    ).toBe(false);
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    // No prior attempt. Do not bypass the guard: only a new terminal observation enables this call.
    f.working.delete(ref.terminal_ref);
    let retired = false;
    f.runtime.retire_idle = vi.fn(async (_ref, opts) => {
      if (!opts.system_finished_turn) throw new Error("missing system turn");
      expect(await opts.workspace_preflight()).toBe(true);
      expect(opts.before_signal()).toBe(true);
      retired = true;
      return {
        ok: true,
        value: { outcome: "exited", process_group_exited: true },
      };
    });
    f.runtime.observe_retirement = async () => ({
      ok: true,
      value: retired ? "exited" : "alive",
    });
    const ready = await row();
    if (!ready?.can_restart)
      throw new Error("expected actionable review handoff");
    await f.restart(a, ready.cause_id);
    await f.restart(a, ready.cause_id);
    await f.service.tick();
    await vi.waitFor(() =>
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          ),
      ).toHaveLength(1),
    );
    expect(
      f.state().events.filter((e) => e.type === "host_ops_action_taken"),
    ).toMatchObject([
      { payload: { dispatch_stall_id: handoff.id, target_id: a.id } },
    ]);
    expect(f.runtime.retire_idle).toHaveBeenCalledOnce();
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(
      f.state().assignments.find((owner) => owner.id === a.id)?.runtime_ref,
    ).toBeNull();
    expect((await row())?.can_restart).not.toBe(true);
    const queued = f
      .state()
      .runs.find((r) => r.assignment_id === a.id && r.status === "queued");
    expect(
      f.state().events.find((e) => e.type === "host_ops_action_finished"),
    ).toMatchObject({ payload: { assignment_id: a.id, run_id: queued?.id } });
    await dispatcher.tick();
    expect(f.options.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        assignment: expect.objectContaining({ id: a.id }),
        run: expect.objectContaining({ id: queued?.id }),
      }),
    );
  } finally {
    await dispatcher.close();
  }
});

test.each(["held", "consumed"])(
  "patrol skips the first %s cause and handles the other card once",
  async (reason) => {
    const f = setup();
    const cards = [f.target.card, f.create().card];
    for (const card of cards)
      f.event("host_ops_patrol_due", {}, f.ops, card.id);
    // Use the actual persisted dispatch order (per-stream seq, then id).
    const [firstNote, nextNote] = f.store.listNotifications({
      project_id: f.project,
      assignment_id: f.ops.id,
    });
    const card = cards.find((c) => c.id === firstNote?.card_id);
    if (!firstNote || !nextNote || !card)
      throw new Error("missing pending notification");
    if (reason === "held")
      f.store.uow.run((tx) =>
        tx.cards.put(f.project, {
          ...card,
          hold: {
            set_by: "system",
            reason: "hold",
            resume_condition: "test",
            set_at: f.clock.now(),
          },
        }),
      );
    else {
      // Previous recovery settled without consuming the original notification.
      const old = f.event("host_ops_action_taken", {
        assignment_id: f.ops.id,
        dispatch_stall_id: firstNote.id,
        tool: "host_ops_restart_assignment",
      });
      f.event("host_ops_action_finished", {
        assignment_id: f.ops.id,
        action_id: old.id,
      });
    }
    f.advance(610_000);
    expect(
      (await f.view()).dispatch_stalls.filter(
        (s) => s.assignment_id === f.ops.id,
      ),
    ).toEqual([
      expect.objectContaining({ cause_id: firstNote.id, can_restart: false }),
      expect.objectContaining({ cause_id: nextNote.id, can_restart: true }),
    ]);
    await f.service.tick();
    await vi.waitFor(() =>
      expect(
        f
          .state()
          .events.some(
            (e) =>
              e.type === "host_ops_action_taken" &&
              (e.payload as { dispatch_stall_id?: string })
                .dispatch_stall_id === nextNote.id,
          ),
      ).toBe(true),
    );
    await f.service.tick();
    await vi.waitFor(() =>
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === f.ops.id && r.status === "queued",
          ),
      ).toHaveLength(1),
    );
    await f.service.tick();
    expect(
      f
        .state()
        .events.filter(
          (e) =>
            e.type === "host_ops_action_taken" &&
            (e.payload as { dispatch_stall_id?: string }).dispatch_stall_id ===
              nextNote.id,
        ),
    ).toHaveLength(1);
  },
);

test("an unacknowledged patrol notification cannot hide a new alert on the project stream", async () => {
  const f = setup();
  const pending = () =>
    f.store.listNotifications({
      project_id: f.project,
      assignment_id: f.ops.id,
      statuses: ["pending"],
    });
  const ownRows = async () =>
    (await f.view()).dispatch_stalls.filter(
      (s) => s.assignment_id === f.ops.id,
    );
  const actions = () =>
    f
      .state()
      .events.filter((e) => e.type === "host_ops_action_taken")
      .map(
        (e) => (e.payload as { dispatch_stall_id: string }).dispatch_stall_id,
      );

  f.advance(1);
  patrolHostOps(f.store, f.project, f.clock, 1);
  const [old] = pending();
  if (!old) throw new Error("missing patrol notification");
  const taken = f.event("host_ops_action_taken", {
    assignment_id: f.ops.id,
    dispatch_stall_id: old.id,
    tool: "host_ops_restart_assignment",
  });
  f.event("host_ops_action_finished", {
    assignment_id: f.ops.id,
    action_id: taken.id,
  });

  // Let an unrelated missing bell reach the threshold and publish a real alert to Ops.
  f.advance(1_000);
  f.event("instruction_issued", { work_item_id: f.target.item.id });
  f.advance(610_000);
  await f.service.tick();
  const next = pending().find((n) => n.id !== old.id);
  if (!next) throw new Error("missing stall attention notification");
  expect(f.state().events.find((e) => e.id === next.event_id)?.type).toBe(
    "dispatch_stall_attention",
  );
  expect(pending().map((n) => n.card_id)).toEqual([undefined, undefined]);
  expect(await ownRows()).toMatchObject([
    { cause_id: old.id, can_restart: false },
  ]);
  expect(actions()).toEqual([old.id]);

  f.advance(610_000);
  expect(await ownRows()).toMatchObject([
    { cause_id: next.id, can_restart: true },
  ]);
  await f.service.tick();
  await vi.waitFor(() => expect(actions()).toEqual([old.id, next.id]));
  await f.service.tick();
  await vi.waitFor(() =>
    expect(
      f
        .state()
        .runs.filter(
          (r) => r.assignment_id === f.ops.id && r.status === "queued",
        ),
    ).toHaveLength(1),
  );
  f.advance(30_000);
  await f.service.tick();
  expect(actions()).toEqual([old.id, next.id]);
});

test.each(["ops", "office", "external"] as const)(
  "undelivered logical bells share the dispatcher resolver (%s)",
  async (mode) => {
    const f = setup();
    const legacy = f.pm();
    const a =
      mode === "external"
        ? f.store.uow.run((tx) => {
            const external = {
              ...legacy,
              id: tx.ids.next(f.project, "assignment"),
              standing_mode: "office" as const,
              external: true,
            };
            tx.assignments.put(f.project, external);
            return external;
          })
        : legacy;
    f.event("patrol_due", {}, mode === "ops" ? "pm_ops" : "pm_office");
    f.advance(610_000);
    expect((await f.view()).dispatch_stalls).toEqual([]);
    f.store.issueToken({
      project_id: f.project,
      assignment_id: a.id,
      role: {
        role_version: 1,
        allowed_tools: mode === "ops" ? ["whoami"] : ["record_decision"],
      },
    });
    const rows = (await f.view()).dispatch_stalls;
    if (mode === "external") {
      expect(rows).toEqual([]);
      return;
    }
    expect(rows).toMatchObject([
      { kind: "standing_backlog", assignment_id: a.id, can_restart: true },
    ]);
    await f.restart(a, rows[0]?.cause_id as string);
    await f.service.tick();
    await vi.waitFor(() =>
      expect(
        f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          ),
      ).toHaveLength(1),
    );
  },
);

function rejected(f: ReturnType<typeof setup>) {
  const { assignment: a, item, card } = f.target;
  const sha = "a".repeat(40);
  const run_id = f.latest().id;
  const [delivery, review] = f.store.uow.run((tx) => {
    const verifier = tx.work_items
      .list(f.project)
      .find((w) => w.card_id === card.id && w.kind === "verify");
    if (!verifier) throw new Error("missing verifier");
    const d = tx.ids.next(f.project, "delivery"),
      r = tx.ids.next(f.project, "review");
    tx.deliveries.put(f.project, {
      id: d,
      work_item_id: item.id,
      run_id,
      kind: "code",
      summary: "test",
      subject: { kind: "git_head", value: sha },
      status: "rejected",
      evidence: [],
      attachments: [],
      known_gaps: [],
      requested_verifiers: [verifier.id],
    });
    tx.reviews.put(f.project, {
      id: r,
      delivery_id: d,
      target_sha: sha,
      work_item_id: verifier.id,
      run_id,
      kind: "code",
      issues: [],
      verdict: "reject",
      blocking: true,
      recheck_required: false,
      attachments: [],
    });
    const current = tx.work_items.get(f.project, item.id);
    if (!current) throw new Error("missing producer");
    tx.work_items.put(f.project, { ...current, status: "changes_requested" });
    return [d, r] as const;
  });
  f.advance(1);
  const signal = f.event(
    "review_submitted",
    {
      review_id: review,
      delivery_id: delivery,
      verdict: "reject",
      rework_allowed: true,
    },
    a,
    card.id,
  );
  const pause = () =>
    f.store.uow.run((tx) => {
      const id = tx.ids.next(f.project, "decision");
      tx.decisions.put(f.project, {
        id,
        key: id,
        kind: "choose",
        card_id: card.id,
        trigger: "review_limit",
        status: "open",
        raised_by: "system",
        decider: "role:pm",
        category: "general",
        question: "方向",
        context: "fixture",
        doc_refs: [],
        options: [],
        recommended: "change_approach",
        blocking: true,
        affected_cards: [card.id],
        affected_work_items: [item.id],
        review_limit_group: {
          delivery_id: delivery,
          target_sha: sha,
          finding_ids: [],
          candidate_items: [item.id],
        },
      });
    });
  f.advance(610_000);
  return { signal, pause };
}

test.each([
  "before_request",
  "before_stop",
  "after_stop",
  "after_queue",
] as const)(
  "review pause %s does not authorize an unrelated followup",
  async (when) => {
    const f = setup();
    f.ownTerminals();
    const a = f.target.assignment;
    const { signal, pause } = rejected(f);
    if (when === "before_request") {
      pause();
      const rows = (await f.view()).dispatch_stalls;
      expect(rows).toMatchObject([
        {
          kind: "notification_backlog",
          restart_blocked: "trigger_blocked",
          can_restart: false,
        },
      ]);
      for (const cause of [signal.id, rows[0]?.cause_id as string])
        await expect(f.restart(a, cause)).rejects.toThrow();
      expect(f.runtime.release).not.toHaveBeenCalled();
      return;
    }
    expect((await f.view()).dispatch_stalls).toContainEqual(
      expect.objectContaining({ cause_id: signal.id, can_restart: true }),
    );
    await f.restart(a, signal.id);
    if (when === "before_stop") pause();
    if (when === "after_stop") {
      const retire = f.runtime.retire_idle;
      if (!retire) throw new Error("missing fixture stop");
      f.runtime.retire_idle = vi.fn(async (ref, opts) => {
        const result = await retire(ref, opts);
        pause();
        return result;
      });
    }
    await f.service.tick();
    await vi.waitFor(() =>
      expect(
        f.state().events.some((e) => e.type === "host_ops_action_finished"),
      ).toBe(true),
    );
    if (when === "after_queue") {
      const run = f.latest();
      expect(run.status).toBe("queued");
      pause();
      expect(reviewRunWakeDisposition(f.state(), a, run)).toBe("paused");
    } else {
      expect(f.state().runs.filter((r) => r.status === "queued")).toEqual([]);
      if (when === "before_stop")
        expect(f.runtime.retire_idle).not.toHaveBeenCalled();
    }
    expect(f.runtime.release).not.toHaveBeenCalled();
  },
);

test("withdrawn rejection cannot authorize a restart via its still-pending notification", async () => {
  const f = setup();
  const { signal } = rejected(f);
  f.store.uow.run((tx) => {
    const [r] = tx.reviews.list(f.project);
    if (!r) throw new Error("missing review");
    tx.reviews.put(f.project, {
      ...r,
      withdrawn: { at: f.clock.now(), rationale: "test" },
    });
  });
  expect((await f.view()).dispatch_stalls).toMatchObject([
    { kind: "notification_backlog", can_restart: false },
  ]);
  await expect(f.restart(f.target.assignment, signal.id)).rejects.toThrow();
  expect(f.runtime.release).not.toHaveBeenCalled();
});

test("A-1800 replay: retained reviewer receives its original instruction after a failed turn recovery", async () => {
  const { f, a, item, notice, run } = endedReviewer(true);
  f.store.uow.run((tx) => {
    const owner = tx.assignments.get(f.project, a.id)!,
      old = tx.runs.get(f.project, run.id)!;
    tx.runs.put(f.project, { ...old, harness: "codex" });
    tx.assignments.put(f.project, {
      ...owner,
      idle_retirement: {
        phase: "waiting",
        runtime_ref: owner.runtime_ref!,
        started_at: f.clock.now(),
        threshold_minutes: 60,
        failures: 40,
        last_failure: "unavailable",
        evidence: {
          stage: "confirm",
          reason: "kept_terminal",
          observation: "alive",
        },
      },
    });
  });
  let ready = false;
  f.runtime.observe_prompt = vi.fn(async () => ({ ok: true, value: ready }));
  const dispatcher = new Dispatcher(f.options);
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  try {
    await dispatcher.tick();
    f.advance(600000);
    await dispatcher.tick();
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(events("bell_turn_recovery_failed")).toHaveLength(1);
    });
    expect(events("bell_turn_recovery_due")).toHaveLength(1);
    f.advance(30000);
    await f.service.tick();
    const alert = events("dispatch_stall_attention").filter(
      (e) =>
        (e.payload as { system_finished_run_id?: string })
          .system_finished_run_id === run.id,
    );
    expect(alert).toMatchObject([
      {
        payload: {
          restart_blocked: "session_maintenance",
          can_restart: false,
          // C-739: PM gets the incident with the managed release entry.
          next_step: expect.stringContaining(
            `PM 核对后可执行受管释放：cardigan assignment stop ${a.id}`,
          ),
          managed_release: { command: `cardigan assignment stop ${a.id}` },
        },
      },
    ]);
    const recipients = f.store
      .listNotifications({ project_id: f.project })
      .filter((n) => n.event_id === alert[0]?.id)
      .map((n) => n.recipient);
    expect(recipients).toEqual([{ kind: "pm_ops" }]);
    expect(f.runtime.wake).not.toHaveBeenCalled();
    ready = true;
    await dispatcher.tick();
    expect(events("retained_session_bell_sent")).toMatchObject([
      { payload: { assignment_id: a.id } },
    ]);
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id),
    ).toMatchObject({ status: "belled" });
    expect(f.runtime.wake).toHaveBeenCalledWith(
      f.refFor(a),
      expect.any(String),
      expect.objectContaining({
        prompt_binding: {
          project_id: f.project,
          assignment_id: a.id,
          harness: "codex",
        },
      }),
    );
    expect(f.state().work_items.find((w) => w.id === item.id)?.status).toBe(
      "waiting_decision",
    );
    expect(f.runtime.release).not.toHaveBeenCalled();
  } finally {
    await dispatcher.close();
  }
});

test.each(["waiting", "stopping"] as const)(
  "C-575 %s handoff keeps one queue; incomplete exit never releases the terminal",
  async (phase) => {
    const { f, a } = reviewerFixture();
    const queue = f.apply((s, actor, p) =>
      queueRun(
        s,
        actor,
        { assignment_id: a.id, model: "fixture", agent_cli_version: "fixture" },
        p,
      ),
    );
    const receipt = "c".repeat(32);
    f.store.uow.run((tx) => {
      const current = tx.assignments.get(f.project, a.id)!;
      const ref = { ...f.refFor(a), local_process_receipt: receipt };
      tx.assignments.put(f.project, {
        ...current,
        runtime_ref: ref,
        idle_retirement: {
          phase,
          started_at: f.clock.now(),
          runtime_ref: ref,
          handoff: true,
          threshold_minutes: 60,
          failures: 3,
        },
      });
    });
    let kernelExit = false;
    let terminalExit = phase === "stopping";
    f.runtime.observe_retirement = vi.fn(async () => ({
      ok: true as const,
      value: terminalExit ? ("exited" as const) : ("alive" as const),
    }));
    f.runtime.confirm_local_exit = vi.fn(async () => ({
      ok: true as const,
      value: kernelExit,
    }));
    vi.mocked(f.runtime.status).mockImplementation(async () => ({
      ok: true as const,
      value: {
        agent: "idle" as const,
        process: terminalExit ? ("exited" as const) : ("alive" as const),
        observed_seq: 1,
      },
    }));
    const signal = vi.fn();
    f.runtime.retire_idle = vi.fn(async (_r, opts) => {
      if (!(await opts.workspace_preflight()) || !opts.before_signal())
        throw new Error("unexpected refusal");
      signal();
      terminalExit = true;
      kernelExit = true;
      return { ok: true as const, value: { outcome: "exited" as const } };
    });
    if (phase === "stopping") {
      await f.service.tick();
      await f.service.tick();
      expect(
        f.state().assignments.find((o) => o.id === a.id)?.idle_retirement
          ?.phase,
      ).toBe("stopping");
      expect(f.runtime.retire_idle).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(
          f.state().events.filter((e) => e.type === "dispatch_stall_attention"),
        ).toHaveLength(1),
      );
      kernelExit = true;
      f.advance(60_000);
    }
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(
        f.state().assignments.find((o) => o.id === a.id)?.idle_retirement,
      ).toBeUndefined();
    });
    expect(f.state().runs.filter((r) => r.assignment_id === a.id)).toEqual([
      queue,
    ]);
    expect(
      f.state().events.filter((e) => e.type === "host_ops_action_taken"),
    ).toHaveLength(1);
    expect(signal).toHaveBeenCalledTimes(phase === "waiting" ? 1 : 0);
    expect(f.runtime.release).not.toHaveBeenCalled();
  },
);

test("a passed precheck with a rejected resume snapshot keeps the undelivered note and hands off once", async () => {
  const f = setup();
  const { assignment: a, card, item } = f.target;
  const old = f.latest();
  f.advance(1000);
  const check = f.event(
    "precheck_finished",
    { status: "passed", assignment_id: a.id, work_item_id: item.id },
    undefined,
    card.id,
  );
  const resume = f.event(
    "work_item_resume_requested",
    {
      assignment_id: a.id,
      work_item_id: item.id,
      previous_run_id: old.id,
      evidence: check.id,
    },
    a,
    card.id,
  );
  f.skipEvents();
  vi.mocked(f.runtime.status).mockResolvedValue({
    ok: false,
    error: { code: "runtime_not_found", message: "missing terminal row" },
  });
  const dispatcher = new Dispatcher({
    ...f.options,
    snapshot: async () => {
      throw new Error("no launch snapshot");
    },
  });
  try {
    await dispatcher.tick();
    const note = f.notes().find((n) => n.event_id === resume.id);
    if (!note) throw new Error("missing resume notification");
    expect(note).toMatchObject({ status: "delivery_failed", attempts: 0 });
    const failure = f
      .state()
      .events.find(
        (e) =>
          e.type === "bell_delivery_failed" &&
          (e.payload as { reason: string }).reason === "snapshot_unavailable",
      );
    if (!failure) throw new Error("missing preflight failure");
    expect(failure.payload).toMatchObject({
      assignment_id: a.id,
      notification_ids: [note.id],
    });
    const rows = async () =>
      (await f.view()).dispatch_stalls.filter((s) => s.assignment_id === a.id);
    const events = (type: string) =>
      f
        .state()
        .events.filter(
          (e) =>
            e.type === type &&
            (e.payload as { assignment_id: string }).assignment_id === a.id,
        );
    // Even a later ordinary status snapshot cannot substitute for bound exit proof.
    vi.mocked(f.runtime.status).mockResolvedValue({
      ok: true,
      value: { process: "exited", agent: "unknown", observed_seq: 2 },
    });
    await f.service.tick();
    expect(await rows()).toMatchObject([
      {
        cause_id: failure.id,
        can_restart: false,
        restart_blocked: "launch_snapshot_unavailable",
      },
    ]);
    f.advance(900_000);
    await f.service.tick();
    await f.service.tick();
    expect(events("dispatch_stall_attention")).toHaveLength(1);
    expect(events("dispatch_stall_handoff_overdue")).toHaveLength(1);
    for (const id of [note.id, resume.id, failure.id])
      await expect(f.restart(a, id)).rejects.toThrow();
    expect(f.notes().find((n) => n.id === note.id)).toEqual(note);
    expect(f.state().runs.filter((r) => r.assignment_id === a.id)).toEqual([
      old,
    ]);
    expect(
      f.state().assignments.find((v) => v.id === a.id)?.runtime_ref,
    ).toEqual(f.refFor(a));
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(f.options.startRun).not.toHaveBeenCalled();
    unwrap(
      f.store.ackEvents({
        project_id: f.project,
        assignment_id: a.id,
        card_id: card.id,
        up_to_seq: resume.seq,
      }),
    );
    expect(await rows()).toEqual([]);
  } finally {
    await dispatcher.close();
  }
});

test.each(["idle", "busy", "darwin"] as const)(
  "C-626: hc reports no activity; a dirty writer resumes once after the bound idle editor holds, never while busy (%s)",
  async (mode) => {
    const idle = mode !== "busy";
    const { f, a, tree, run } = endedReviewer(
      false,
      mode === "darwin" ? "mac" : "local",
    );
    // A writer checkout with an uncommitted draft (A-78 had 183 changes).
    const branch = "agent/test/c626";
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", tree, ...args], { encoding: "utf8" }).trim();
    git("checkout", "-q", "-b", branch);
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    const sha = git("rev-parse", "HEAD");
    writeFileSync(join(tree, "draft"), "uncommitted work");
    f.store.uow.run((tx) => {
      const role = tx.roles.get(f.project, {
        role_id: a.role_id,
        role_version: a.role_version,
      });
      const owner = tx.assignments.get(f.project, a.id);
      const ended = tx.runs.get(f.project, run.id);
      if (!role || !owner || !ended) throw new Error("missing fixture");
      tx.roles.put(f.project, { ...role, worktree: "write" });
      tx.assignments.put(f.project, { ...owner, branch, base_sha: sha });
      tx.runs.put(f.project, { ...ended, harness: "claude-code" });
    });
    // macOS: the same writer on a registered worker generation (A-78).
    const mac = darwinWorker(f, a, run, tree);
    if (mode === "darwin") mac.install(() => stopped);
    // hc has no activity for the CLI. Only the bound empty editor (here: the
    // adapter's prompt-gated owner observation) can stand in for idle.
    let stopped = false;
    vi.mocked(f.runtime.status).mockImplementation(async () => ({
      ok: true,
      value: {
        process: stopped ? "exited" : "alive",
        agent: "unknown",
        observed_seq: 1,
      },
    }));
    f.runtime.observe_retirement = vi.fn(async (_ref, identity) => ({
      ok: true as const,
      value: stopped
        ? ("exited" as const)
        : idle && identity.idle_prompt?.harness === "claude-code"
          ? ("alive" as const)
          : ("unknown" as const),
    }));
    f.runtime.retire_idle = vi.fn<NonNullable<Runtime["retire_idle"]>>(
      async (_ref, options) => {
        if (
          !options.system_finished_turn ||
          !options.idle_prompt ||
          !(await options.workspace_preflight()) ||
          !options.before_signal()
        )
          return {
            ok: true,
            value: {
              outcome: "withdrawn",
              evidence: { stage: "TERM", reason: "guard_changed" },
            },
          };
        stopped = true;
        return {
          ok: true,
          value: {
            outcome: "exited",
            process_group_exited: true,
            stop: {
              path: mode === "darwin" ? "darwin_pid" : "linux_pidfd",
              signal: "TERM",
              pid: 4242,
            },
          },
        };
      },
    );
    const backup = vi.fn(async () => ({
      sha,
      ref: "refs/cardigan/stall-backups/test",
    }));
    const service = new HostOpsService({
      ...f.options,
      contextUsage: { execution: { mode: "local", dataDir: f.dataDir } },
      stallBackup: backup,
      ...(mode === "darwin"
        ? {
            workerExecution: (_p: string, machine: string) =>
              machine === "mac" ? mac.execution : undefined,
          }
        : {}),
    });
    const dispatcher = new Dispatcher(f.options);
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    // One stall-patrol pass: wait for its owner observations (strict, then
    // prompt-gated) so the clock does not move under an in-flight pass.
    const patrol = async () => {
      const observe = vi.mocked(f.runtime.observe_retirement!);
      const before = observe.mock.calls.length;
      await service.tick();
      await vi.waitFor(() =>
        expect(observe.mock.calls.length).toBeGreaterThanOrEqual(before + 2),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      await service.tick();
    };
    try {
      await dispatcher.tick();
      f.advance(600000);
      await dispatcher.tick();
      expect(events("bell_turn_recovery_due")).toHaveLength(1);
      // Inside the window: nothing is stopped, queued or alerted.
      await patrol();
      f.advance(31_000);
      await patrol();
      expect(events("host_ops_action_taken")).toEqual([]);
      expect(f.runtime.retire_idle).not.toHaveBeenCalled();
      if (idle) expect(events("bell_turn_recovery_failed")).toEqual([]);
      f.advance(31_000);
      await patrol();
      await vi.waitFor(
        async () => {
          await service.tick();
          if (idle)
            expect(
              events("host_ops_action_finished").filter(
                (e) => (e.payload as { run_id?: string }).run_id,
              ),
            ).toHaveLength(1);
          else expect(events("dispatch_stall_attention")).toHaveLength(1);
        },
        { timeout: 10000 },
      );
      // Later passes neither stop again nor alert again.
      for (let i = 0; i < 3; i++) {
        f.advance(31_000);
        if (mode === "busy") await patrol();
        else await service.tick();
      }
      if (mode === "busy") {
        // Busy: kept as is, Ops told once, no signal, the draft untouched.
        expect(f.runtime.retire_idle).not.toHaveBeenCalled();
        expect(f.runtime.release).not.toHaveBeenCalled();
        expect(events("bell_turn_recovery_failed")).toMatchObject([
          {
            payload: {
              reason: "unsafe_evidence",
              terminal_owner: "unconfirmed",
              can_restart: false,
            },
          },
        ]);
        expect(events("dispatch_stall_attention")).toHaveLength(1);
        expect(events("host_ops_action_taken")).toEqual([]);
        expect(backup).not.toHaveBeenCalled();
        expect(
          f.state().assignments.find((v) => v.id === a.id)?.runtime_ref,
        ).toEqual(f.refFor(a));
      } else {
        // macOS: settled only once the registered worker group is gone.
        if (mode === "darwin") expect(mac.groupChecks()).toBeGreaterThan(0);
        // Backup verified before the one owner-bound TERM; the draft stays.
        expect(events("dispatch_stall_backup_verified")).toHaveLength(1);
        expect(f.runtime.retire_idle).toHaveBeenCalledOnce();
        expect(f.runtime.release).not.toHaveBeenCalled();
        expect(events("host_ops_action_taken")).toHaveLength(1);
        expect(events("dispatch_stall_turn_exit")).toMatchObject([
          {
            payload: {
              assignment_id: a.id,
              system_finished_run_id: run.id,
              idle_basis: "bound_idle_prompt",
              exit_path: mode === "darwin" ? "darwin_pid" : "linux_pidfd",
              signal: "TERM",
              pid: 4242,
              result: "exited",
            },
          },
        ]);
        expect(events("bell_turn_recovery_failed")).toEqual([]);
        const queued = f
          .state()
          .runs.filter(
            (r) => r.assignment_id === a.id && r.status === "queued",
          );
        expect(queued).toHaveLength(1);
        await dispatcher.tick();
        await dispatcher.tick();
        expect(f.options.startRun).toHaveBeenCalledOnce();
        expect(f.options.startRun).toHaveBeenCalledWith(
          expect.objectContaining({
            run: expect.objectContaining({ id: queued[0]?.id }),
          }),
        );
      }
      expect(readFileSync(join(tree, "draft"), "utf8")).toBe(
        "uncommitted work",
      );
      expect(git("rev-parse", "HEAD")).toBe(sha);
    } finally {
      mac.restore();
      await dispatcher.close();
      await service.close();
    }
  },
  20000,
);

/** C-626: rebind an ended writer to a macOS worker generation. Worker
 * commands run on this host against the same checkout; only the registered
 * process-group check and the worker journal are substituted. */
function darwinWorker(
  f: ReturnType<typeof endedReviewer>["f"],
  a: Assignment,
  run: Run,
  tree: string,
) {
  const target = {
    project_id: f.project,
    machine_id: "mac",
    session: "fixture",
    generation: "initial",
    fingerprint: "f".repeat(64),
  };
  const execution = {
    mode: "agent-ssh" as const,
    machine: "mac",
    dataDir: f.dataDir,
    agentRoot: join(f.dataDir, "agent"),
    gid: 1,
    user: "worker",
    identityFile: "/fixture/id",
    knownHostsFile: "/fixture/hosts",
    target,
    macosCore: { python: "/usr/bin/python3", retiredLaunchdLabel: "fixture" },
    fileHelper: {
      python: "/usr/bin/python3",
      path: "/fixture/worker-files.py",
    },
  };
  const ref = {
    machine_id: "mac",
    runtime_machine: "mac",
    terminal_ref: "mac/t626",
    agent_name: "coder-c626",
    target,
    launch_generation: { run_id: run.id, generation: "g1" },
  };
  const process = {
    machine: target.fingerprint,
    terminal: "g1",
    pid: 4242,
    uid: 501,
    process_group: 4242,
    boot: "boot",
    start: "1",
  };
  let checks = 0;
  const spies: Array<{ mockRestore: () => void }> = [];
  return {
    execution,
    groupChecks: () => checks,
    restore: () => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    },
    install: (gone: () => boolean) => {
      f.store.uow.run((tx) => {
        const owner = tx.assignments.get(f.project, a.id);
        const ended = tx.runs.get(f.project, run.id);
        if (!owner || !ended) throw new Error("missing fixture");
        tx.assignments.put(f.project, {
          ...owner,
          runtime_ref: ref,
          worktree_path: tree,
        });
        const { bell_delivery: _b, recovery_runtime: _r, ...rest } = ended;
        tx.runs.put(f.project, {
          ...rest,
          launch_publication: {
            generation: "g1",
            target,
            phase: "started",
            runtime_ref: ref,
            process,
          } as never,
        });
      });
      spies.push(
        vi
          .spyOn(herdr, "agentProcessCommand")
          .mockImplementation(async (_e, argv) => {
            // The registered group check (groupGone) is the only substitute.
            if (argv[3]?.includes("os.kill(process, 0)")) {
              checks++;
              return {
                file: "python3",
                args: ["-c", gone() ? "print('gone')" : "raise SystemExit(1)"],
              };
            }
            return { file: argv[0]!, args: argv.slice(1) };
          }),
        vi.spyOn(herdr, "workerFiles").mockImplementation(
          async () =>
            ({
              version: 1,
              phase: "running",
              observed: gone() ? "exited" : "alive",
              process,
              project: f.project,
              assignment: a.id,
              run: run.id,
              generation: "g1",
              target: target.fingerprint,
            }) as never,
        ),
      );
    },
  };
}

// C-739 (sensen C-115, A-317): the system finished the Run, the old turn's
// owner check keeps answering "cannot tell" (alive/unknown) and work waits.
// Before, it sat until a watchdog ran a managed stop by hand.
function unconfirmedTurn(f: ReturnType<typeof endedReviewer>["f"]) {
  let released = false;
  vi.mocked(f.runtime.status).mockImplementation(async () => ({
    ok: true,
    value: {
      process: released ? "exited" : "alive",
      agent: "unknown",
      observed_seq: 1,
    },
  }));
  // The turn check cannot confirm the old turn ended; the session itself is
  // this Assignment's live terminal (what a managed stop checks).
  f.runtime.observe_retirement = vi.fn(async (_ref, identity) => ({
    ok: true as const,
    value: released
      ? ("exited" as const)
      : identity.system_finished_turn
        ? ("unknown" as const)
        : ("alive" as const),
  }));
  vi.mocked(f.runtime.release).mockImplementation(async () => {
    released = true;
    return { ok: true, value: undefined };
  });
  return { released: () => released };
}
/** One stall-patrol pass (the poll runs in the background). */
async function patrolPass(service: { tick(): Promise<void> }) {
  await service.tick();
  await new Promise((resolve) => setTimeout(resolve, 100));
}

test.each(["notice", "queued"] as const)(
  "C-739: an unconfirmed system-ended turn with waiting work (%s) is released after 3 minutes; the work starts in a new session",
  async (work) => {
    const ended = endedReviewer();
    const { f, a, card, item, run } = ended;
    let notice = ended.notice;
    if (work === "notice") {
      // The waiting work is a new instruction; the decision note was read.
      const read = f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id);
      if (!read) throw new Error("missing decision note");
      f.store.uow.run(() =>
        moveNotification(f.store.database, {
          project_id: f.project,
          id: read.id,
          event: "ack",
          at: f.clock.now(),
        }),
      );
      notice = f.event(
        "instruction_issued",
        { work_item_id: item.id },
        a,
        card.id,
      );
    }
    const successor =
      work === "queued"
        ? f.apply((state, actor, p) =>
            queueRun(
              state,
              actor,
              {
                assignment_id: a.id,
                model: "fixture",
                agent_cli_version: "fixture",
              },
              p,
            ),
          )
        : undefined;
    unconfirmedTurn(f);
    // Ignored build output is not work in progress.
    writeFileSync(join(ended.tree, ".git", "info", "exclude"), "build/\n");
    mkdirSync(join(ended.tree, "build"));
    writeFileSync(join(ended.tree, "build", "out.js"), "generated");
    const ref = f.refFor(a);
    const dispatcher = new Dispatcher(f.options);
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    try {
      await dispatcher.tick();
      expect(events("bell_wake_deferred")).toMatchObject([
        { payload: { reason: "system_finished_turn", run_id: run.id } },
      ]);
      // Inside the window nothing is touched.
      f.advance(150_000);
      await patrolPass(f.service);
      expect(f.runtime.release).not.toHaveBeenCalled();
      f.advance(31_000);
      await f.service.tick();
      await vi.waitFor(() =>
        expect(events("session_replaced")).toMatchObject([
          {
            card_id: expect.any(String),
            payload: {
              assignment_id: a.id,
              reason: "system_turn_unconfirmed",
              trigger: "system_turn",
              system_finished_run_id: run.id,
              workspace: "clean",
              old_runtime_ref: ref,
              cancelled_run_ids: [],
            },
          },
        ]),
      );
      expect(f.runtime.release).toHaveBeenCalledOnce();
      expect(f.runtime.release).toHaveBeenCalledWith(ref, { force: true });
      expect(f.state().assignments.find((v) => v.id === a.id)).toMatchObject({
        runtime_ref: null,
        status: "active",
      });
      expect(events(SESSION_RELEASE_HELD)).toEqual([]);
      // The dispatcher now starts the waiting work in a new session.
      await dispatcher.tick();
      await dispatcher.tick();
      expect(f.options.startRun).toHaveBeenCalledOnce();
      if (successor)
        expect(f.options.startRun).toHaveBeenCalledWith(
          expect.objectContaining({
            run: expect.objectContaining({ id: successor.id }),
          }),
        );
      const original = f.store
        .listNotifications({ project_id: f.project, assignment_id: a.id })
        .find((n) => n.event_id === notice.id);
      expect(original).toMatchObject({ status: "belled", seq: notice.seq });
      expect(original?.run_id).not.toBe(run.id);
      // Nothing is left for the 10-minute turn recovery or Ops.
      f.advance(600_000);
      await dispatcher.tick();
      await patrolPass(f.service);
      expect(events("bell_turn_recovery_due")).toEqual([]);
      expect(events("bell_turn_recovery_failed")).toEqual([]);
      expect(events("dispatch_stall_attention")).toEqual([]);
      expect(f.runtime.release).toHaveBeenCalledOnce();
    } finally {
      await dispatcher.close();
    }
  },
);

// C-910 (sensen SEN-C-383, SEN-C-413, SEN-C-467#15: A-1528, godot on a
// resource machine): request_decision ended the Run, PM approved within
// seconds, and the resumed Run of the same Assignment queued behind the old
// Claude Code session sitting at its empty editor. That evidence confirmed
// the turn's owner, so the 3-minute release kept deferring to the ordinary
// turn recovery, which only acts at the 10-minute deadline; a human stopped
// the session after 6–7 minutes each time.
test.each(["godot", "plain"] as const)(
  "C-910: a confirmed-idle system-ended turn with its resumed Run queued (%s) is released without waiting for the 10-minute recovery",
  async (mode) => {
    const ended = endedReviewer();
    const { f, a, item, run } = ended;
    if (mode === "godot")
      f.store.uow.run((tx) =>
        tx.work_items.put(f.project, {
          ...tx.work_items.get(f.project, item.id)!,
          requirements: { capabilities: ["godot"] },
        }),
      );
    const successor = f.apply((state, actor, p) =>
      queueRun(
        state,
        actor,
        { assignment_id: a.id, model: "fixture", agent_cli_version: "fixture" },
        p,
      ),
    );
    const queuedAt = Date.parse(f.clock.now());
    let released = false;
    // hc reports no activity for Claude Code; the turn's owner is confirmed
    // (its bound empty editor), as in production.
    vi.mocked(f.runtime.status).mockImplementation(async () => ({
      ok: true,
      value: {
        process: released ? "exited" : "alive",
        agent: "unknown",
        observed_seq: 1,
      },
    }));
    f.runtime.observe_retirement = vi.fn(async () => ({
      ok: true as const,
      value: released ? ("exited" as const) : ("alive" as const),
    }));
    vi.mocked(f.runtime.release).mockImplementation(async () => {
      released = true;
      return { ok: true, value: undefined };
    });
    const ref = f.refFor(a);
    const dispatcher = new Dispatcher({
      ...f.options,
      resourceLimits: () => new Map([["godot", 1]]),
    });
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    try {
      await dispatcher.tick();
      expect(events("bell_wake_deferred")).toMatchObject([
        { payload: { reason: "system_finished_turn", run_id: run.id } },
      ]);
      expect(f.options.startRun).not.toHaveBeenCalled();
      if (mode === "godot") {
        // The resumed Run needs godot: one patrol pass after the short grace.
        f.advance(25_000);
      } else {
        // Inside the 3-minute window nothing is touched.
        f.advance(150_000);
        await patrolPass(f.service);
        expect(f.runtime.release).not.toHaveBeenCalled();
        f.advance(31_000);
      }
      await f.service.tick();
      await vi.waitFor(() =>
        expect(events("session_replaced")).toMatchObject([
          {
            payload: {
              assignment_id: a.id,
              reason: "system_turn_unconfirmed",
              trigger: "system_turn",
              system_finished_run_id: run.id,
              workspace: "clean",
              old_runtime_ref: ref,
              cancelled_run_ids: [],
              ...(mode === "godot"
                ? { queued_run_id: successor.id, resource: "godot" }
                : {}),
            },
          },
        ]),
      );
      const payload = events("session_replaced")[0]!.payload;
      if (mode === "plain") expect(payload).not.toHaveProperty("resource");
      else
        expect(
          f.state().timeline.find((t) => t.body.includes("稀缺资源 godot"))
            ?.body,
        ).toContain(`本指派排队的 ${successor.id}在等 godot`);
      expect(events(SESSION_RELEASE_HELD)).toEqual([]);
      expect(events("bell_turn_recovery_due")).toEqual([]);
      await dispatcher.tick();
      await dispatcher.tick();
      expect(f.options.startRun).toHaveBeenCalledWith(
        expect.objectContaining({
          run: expect.objectContaining({ id: successor.id }),
        }),
      );
      if (mode === "godot")
        // Queued to dispatched within a minute, without host operations.
        expect(Date.parse(f.clock.now()) - queuedAt).toBeLessThan(60_000);
      expect(events("host_ops_action_taken")).toEqual([]);
    } finally {
      await dispatcher.close();
    }
  },
);

test.each(["dirty", "working", "conflict", "exit_unconfirmed"] as const)(
  "C-739: an unconfirmed turn is kept (%s); PM gets the reason and the managed release entry",
  async (mode) => {
    const { f, a, tree, run } = endedReviewer();
    const turn = unconfirmedTurn(f);
    if (mode === "dirty") writeFileSync(join(tree, "draft"), "uncommitted");
    if (mode === "working")
      vi.mocked(f.runtime.status).mockResolvedValue({
        ok: true,
        value: { process: "alive", agent: "working", observed_seq: 1 },
      });
    if (mode === "conflict")
      f.runtime.observe_retirement = vi.fn(async () => ({
        ok: false as const,
        error: { code: "runtime_conflict" as const, message: "other owner" },
      }));
    if (mode === "exit_unconfirmed") {
      // Neither the release nor the kernel proves this session gone.
      f.runtime.observe_retirement = vi.fn(async () => ({
        ok: true as const,
        value: "unknown" as const,
      }));
      vi.mocked(f.runtime.release).mockResolvedValue({
        ok: true,
        value: undefined,
      });
    }
    const dispatcher = new Dispatcher(f.options);
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    const ringsFor = (id: string | undefined) =>
      f.store
        .listNotifications({ project_id: f.project })
        .filter((n) => n.event_id === id)
        .map((n) => n.recipient);
    try {
      await dispatcher.tick();
      f.advance(181_000);
      await f.service.tick();
      const handedOff = mode === "dirty" || mode === "exit_unconfirmed";
      if (handedOff)
        await vi.waitFor(() =>
          expect(events(SESSION_RELEASE_HELD)).toMatchObject([
            {
              payload: {
                assignment_id: a.id,
                system_finished_run_id: run.id,
                reason:
                  mode === "dirty"
                    ? "workspace=dirty"
                    : "exit_unconfirmed:unproven",
                terminal_owner: "unknown",
                managed_release: {
                  command: `cardigan assignment stop ${a.id}`,
                },
                next_step: expect.stringContaining(
                  `PM 核对后可执行受管释放：cardigan assignment stop ${a.id}`,
                ),
              },
            },
          ]),
        );
      else await new Promise((resolve) => setTimeout(resolve, 100));
      const held = events(SESSION_RELEASE_HELD);
      if (handedOff)
        expect(ringsFor(held[0]?.id)).toEqual([{ kind: "pm_ops" }]);
      else expect(held).toEqual([]);
      // Only the exit check closed a terminal; the session stays bound.
      expect(f.runtime.release).toHaveBeenCalledTimes(
        mode === "exit_unconfirmed" ? 1 : 0,
      );
      expect(turn.released()).toBe(false);
      expect(events("session_replaced")).toEqual([]);
      expect(
        f.state().assignments.find((v) => v.id === a.id)?.runtime_ref,
      ).toEqual(f.refFor(a));
      expect(f.options.startRun).not.toHaveBeenCalled();
      // Later passes do not ring PM again.
      f.advance(31_000);
      await patrolPass(f.service);
      expect(events(SESSION_RELEASE_HELD)).toHaveLength(handedOff ? 1 : 0);
      if (mode !== "dirty") return;
      // The 10-minute turn recovery fails as before, recorded for PM without
      // a second ring; its stall handoff goes to PM, never host operations.
      f.advance(400_000);
      await dispatcher.tick();
      expect(events("bell_turn_recovery_due")).toHaveLength(1);
      await f.service.tick();
      await vi.waitFor(() =>
        expect(events("bell_turn_recovery_failed")).toHaveLength(1),
      );
      await vi.waitFor(() =>
        expect(events("dispatch_stall_attention")).toHaveLength(1),
      );
      expect(events("dispatch_stall_attention")[0]?.payload).toMatchObject({
        managed_release: { command: `cardigan assignment stop ${a.id}` },
      });
      expect(ringsFor(events("bell_turn_recovery_failed")[0]?.id)).toEqual([]);
      expect(ringsFor(events("dispatch_stall_attention")[0]?.id)).toEqual([]);
      expect(f.runtime.release).not.toHaveBeenCalled();
    } finally {
      await dispatcher.close();
    }
  },
);

test.each(["darwin", "unbound"] as const)(
  "C-739: a remote worker's unconfirmed turn (%s) is released only with a bound clean checkout",
  async (mode) => {
    const { f, a, tree, run } = endedReviewer(false, "mac");
    // As in A-317: the resumed decision queued a Run behind the ended turn.
    const successor = f.apply((state, actor, p) =>
      queueRun(
        state,
        actor,
        { assignment_id: a.id, model: "fixture", agent_cli_version: "fixture" },
        p,
      ),
    );
    const mac = darwinWorker(f, a, run, tree);
    const turn = unconfirmedTurn(f);
    mac.install(() => turn.released());
    const service = new HostOpsService({
      ...f.options,
      contextUsage: { execution: { mode: "local", dataDir: f.dataDir } },
      ...(mode === "darwin"
        ? {
            workerExecution: (_p: string, machine: string) =>
              machine === "mac" ? mac.execution : undefined,
          }
        : {}),
    });
    const dispatcher = new Dispatcher(f.options);
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    try {
      await dispatcher.tick();
      f.advance(181_000);
      await service.tick();
      if (mode === "darwin") {
        await vi.waitFor(() =>
          expect(events("session_replaced")).toMatchObject([
            {
              payload: {
                assignment_id: a.id,
                trigger: "system_turn",
                system_finished_run_id: run.id,
              },
            },
          ]),
        );
        expect(f.runtime.release).toHaveBeenCalledOnce();
        expect(
          f.state().assignments.find((v) => v.id === a.id)?.runtime_ref,
        ).toBeNull();
        await dispatcher.tick();
        await dispatcher.tick();
        expect(f.options.startRun).toHaveBeenCalledOnce();
        expect(f.options.startRun).toHaveBeenCalledWith(
          expect.objectContaining({
            run: expect.objectContaining({ id: successor.id }),
          }),
        );
      } else {
        // No bound worker: the checkout cannot be inspected.
        await vi.waitFor(() =>
          expect(events(SESSION_RELEASE_HELD)).toMatchObject([
            {
              payload: {
                reason: "workspace=unknown",
                machine_id: "mac",
                queued_run_id: successor.id,
              },
            },
          ]),
        );
        expect(f.runtime.release).not.toHaveBeenCalled();
        expect(f.options.startRun).not.toHaveBeenCalled();
      }
    } finally {
      mac.restore();
      await dispatcher.close();
      await service.close();
    }
  },
);

// C-739#3 (sensen C-105 W-317, A-327, mac-mini): the work item was ready for
// 157 minutes without a Run while idle retirement of the live session was
// started and given back for business work again and again; a watchdog's
// managed stop let the new Run start within 30 seconds.
test.each(["local", "dirty", "single", "darwin"] as const)(
  "C-739: work waiting while idle retirement keeps withdrawing releases the session after 3 minutes (%s)",
  async (mode) => {
    const { f, a, card, item, tree } = reviewerFixture(
      mode === "darwin" ? "mac" : "local",
    );
    const run = f.session(a);
    const mac = darwinWorker(f, a, run, tree);
    unconfirmedTurn(f);
    if (mode === "darwin") mac.install(() => false);
    if (mode === "dirty") writeFileSync(join(tree, "draft"), "uncommitted");
    const service =
      mode === "darwin"
        ? new HostOpsService({
            ...f.options,
            contextUsage: { execution: { mode: "local", dataDir: f.dataDir } },
            workerExecution: (_p: string, machine: string) =>
              machine === "mac" ? mac.execution : undefined,
          })
        : f.service;
    const ref = () => f.state().assignments.find((v) => v.id === a.id);
    const session = ref()?.runtime_ref;
    // As in A-1800: a retained retirement of the kept terminal whose CLI
    // prompt cannot be confirmed, so the dispatcher does not wake it.
    f.store.uow.run((tx) => {
      const owner = tx.assignments.get(f.project, a.id);
      const ended = tx.runs.get(f.project, run.id);
      if (!owner?.runtime_ref || !ended) throw new Error("missing fixture");
      tx.runs.put(f.project, { ...ended, harness: "codex" });
      tx.assignments.put(f.project, {
        ...owner,
        idle_retirement: {
          phase: "waiting",
          runtime_ref: owner.runtime_ref,
          started_at: f.clock.now(),
          threshold_minutes: 60,
          failures: 3,
          last_failure: "unavailable",
          evidence: {
            stage: "confirm",
            reason: "kept_terminal",
            observation: "alive",
          },
        },
      });
    });
    f.runtime.observe_prompt = vi.fn(async () => ({ ok: true, value: false }));
    // Retirement attempts were given up (C-690 business work).
    f.advance(60_000);
    const retirement = (type: string, payload: Record<string, unknown>) =>
      f.store.uow.run((tx) =>
        tx.events.append(f.project, {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence(f.project, card.id),
          card_id: card.id,
          type,
          actor: { kind: "system", project_id: f.project },
          created_at: f.clock.now(),
          payload: { assignment_id: a.id, ...payload } as never,
        }),
      );
    retirement("idle_session_retirement_withdrawn", {
      runtime_ref: session,
      evidence: { stage: "TERM", reason: "guard_changed" },
    });
    if (mode !== "single")
      retirement("idle_session_retirement_released", {
        reason: "business_work",
        handoff: true,
        failures: 3,
      });
    const notice = f.event(
      "instruction_issued",
      { work_item_id: item.id },
      a,
      card.id,
    );
    const dispatcher = new Dispatcher(f.options);
    const events = (type: string) =>
      f.state().events.filter((e) => e.type === type);
    try {
      // hc cannot tell whether the CLI is idle: the dispatcher does not wake it.
      await dispatcher.tick();
      expect(f.options.startRun).not.toHaveBeenCalled();
      f.advance(150_000);
      await patrolPass(service);
      expect(f.runtime.release).not.toHaveBeenCalled();
      f.advance(31_000);
      await service.tick();
      if (mode === "local" || mode === "darwin") {
        await vi.waitFor(() =>
          expect(events("session_replaced")).toMatchObject([
            {
              payload: {
                assignment_id: a.id,
                reason: "retirement_withdrawn",
                trigger: "retirement_withdrawn",
                withdrawals: 2,
                workspace: "clean",
                old_runtime_ref: session,
              },
            },
          ]),
        );
        expect(f.runtime.release).toHaveBeenCalledWith(session, {
          force: true,
        });
        expect(ref()?.runtime_ref).toBeNull();
        await dispatcher.tick();
        await dispatcher.tick();
        expect(f.options.startRun).toHaveBeenCalledOnce();
        expect(
          f.store
            .listNotifications({ project_id: f.project, assignment_id: a.id })
            .find((n) => n.event_id === notice.id),
        ).toMatchObject({ status: "belled" });
        return;
      }
      if (mode === "dirty") {
        await vi.waitFor(() =>
          expect(events(SESSION_RELEASE_HELD)).toMatchObject([
            {
              payload: {
                assignment_id: a.id,
                trigger: "retirement_withdrawn",
                withdrawals: 2,
                reason: "workspace=dirty",
                notification_ids: [expect.any(String)],
                managed_release: {
                  command: `cardigan assignment stop ${a.id}`,
                },
              },
            },
          ]),
        );
        expect(
          f.store
            .listNotifications({ project_id: f.project })
            .filter((n) => n.event_id === events(SESSION_RELEASE_HELD)[0]?.id)
            .map((n) => n.recipient),
        ).toEqual([{ kind: "pm_ops" }]);
      } else {
        // One withdrawal is not a loop: left to the ordinary paths.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(events(SESSION_RELEASE_HELD)).toEqual([]);
      }
      expect(f.runtime.release).not.toHaveBeenCalled();
      expect(events("session_replaced")).toEqual([]);
      expect(ref()?.runtime_ref).toEqual(session);
      expect(f.options.startRun).not.toHaveBeenCalled();
    } finally {
      mac.restore();
      await dispatcher.close();
      if (service !== f.service) await service.close();
    }
  },
);

test("C-871: a standing PM's stalled bell on a held card stays restartable", async () => {
  const f = setup();
  const pm = f.pm();
  const card = f.target.card;
  f.store.uow.run((tx) =>
    tx.cards.put(f.project, {
      ...card,
      hold: {
        set_by: "human",
        reason: "等 C-2 合并",
        resume_condition: "C-2 已合并",
        set_at: f.clock.now(),
      },
    }),
  );
  f.skipEvents();
  const bell = f.event("comment_posted", {}, pm, card.id);
  f.advance(610_000);
  const rows = (await f.view()).dispatch_stalls.filter(
    (s) => s.assignment_id === pm.id,
  );
  // SEN-C-329: this row used to say card_held, so nobody could restart it.
  expect(rows).toMatchObject([{ kind: "standing_backlog", can_restart: true }]);
  expect(
    f.store
      .listNotifications({ project_id: f.project, assignment_id: pm.id })
      .find((n) => n.event_id === bell.id)?.card_id,
  ).toBe(card.id);
});
