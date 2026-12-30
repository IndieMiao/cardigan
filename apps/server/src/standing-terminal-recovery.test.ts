import {
  type Assignment,
  postComment,
  type RuntimeObservation,
  type RuntimeResult,
} from "@cardigan/domain";
import { afterEach, expect, test, vi } from "vitest";
import { recoveryFixture } from "../test-support/recovery.js";
import { Dispatcher } from "./dispatch.js";

/**
 * C-1115 replay: the control host rebooted while the standing host operator
 * A-3119 ran a Run. Afterwards hc reported its terminal finished, the Run
 * still counted as running with the runtime `idle`, and only a human
 * `cardigan host-ops restart` brought the session back.
 */
const SEC = 1000;
let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  close = undefined;
});

type Terminal = "gone" | "finished" | "alive" | "working";
function setup(kind: "host_ops" | "office" | "ops" = "host_ops") {
  const f = recoveryFixture();
  close = f.close;
  const put = (a: Assignment, patch: Partial<Assignment>) =>
    f.store.uow.run((tx) => {
      const next = { ...a, ...patch } as Assignment;
      tx.assignments.put(f.project, next);
      return next;
    });
  // PM Ops is on duty with a healthy idle session of its own.
  const ops = put(f.pm(), { standing_mode: "ops" });
  f.session(ops);
  const owner =
    kind === "host_ops"
      ? f.hostOps()
      : kind === "office"
        ? put(f.pm(), { standing_mode: "office" })
        : ops;
  const stuck = f.session(owner, false);
  const ref = f.refFor(owner);
  const terminal = { state: "alive" as Terminal };
  vi.mocked(f.runtime.status).mockImplementation(
    async (r): Promise<RuntimeResult<RuntimeObservation>> => {
      if (r.terminal_ref !== ref.terminal_ref || terminal.state === "alive")
        return {
          ok: true,
          value: { process: "alive", agent: "idle", observed_seq: 1 },
        };
      if (terminal.state === "working")
        return {
          ok: true,
          value: { process: "alive", agent: "working", observed_seq: 1 },
        };
      return terminal.state === "finished"
        ? {
            ok: true,
            value: { process: "exited", agent: "unknown", observed_seq: 2 },
          }
        : {
            ok: false,
            error: { code: "runtime_not_found", message: "gone" },
          };
    },
  );
  f.skipEvents();
  const dispatcher = new Dispatcher({
    ...f.options,
    pmRecoveryIntervalMs: 30 * SEC,
  });
  const pass = async (ms = 30 * SEC) => {
    f.advance(ms);
    await dispatcher.tick();
  };
  const events = (type: string) =>
    f
      .state()
      .events.filter(
        (e) =>
          e.type === type &&
          (e.payload as { assignment_id?: string }).assignment_id === owner.id,
      );
  const runs = () => f.state().runs.filter((r) => r.assignment_id === owner.id);
  const current = () => f.state().assignments.find((a) => a.id === owner.id);
  const probes = () =>
    vi
      .mocked(f.runtime.status)
      .mock.calls.filter(([r]) => r.terminal_ref === ref.terminal_ref).length;
  return {
    f,
    ops,
    owner,
    stuck,
    ref,
    terminal,
    dispatcher,
    pass,
    events,
    runs,
    current,
    probes,
  };
}
const recovered = (kind: "host_ops" | "office" | "ops") =>
  kind === "host_ops" ? "standing_host_ops_recovered" : "standing_pm_recovered";

test.each([
  ["host_ops", "finished"],
  ["host_ops", "gone"],
  ["office", "finished"],
  ["ops", "gone"],
] as const)(
  "a standing %s session whose terminal is %s while its Run still runs gets a new session that continues",
  async (kind, state) => {
    const t = setup(kind);
    const earlier = new Set(t.runs().map((r) => r.id));
    expect(t.current()).toMatchObject({
      runtime_state: "running",
      runtime_ref: t.ref,
    });
    t.terminal.state = state;
    // The first sighting alone proves nothing.
    await t.pass();
    await t.pass();
    expect(t.events(recovered(kind))).toHaveLength(0);
    expect(t.runs().find((r) => r.id === t.stuck.id)?.status).toBe("running");
    // Still gone on the next check: the old turn ends, the session is replaced.
    await t.pass();
    const [fact] = t.events(recovered(kind));
    expect(fact?.payload).toMatchObject({
      assignment_id: t.owner.id,
      cause: "terminal_gone",
      interrupted_run_ids: [t.stuck.id],
      old_runtime_ref: t.ref,
    });
    expect(t.events("standing_session_restarted")).toMatchObject([
      { payload: { cancelled_run_ids: [t.stuck.id] } },
    ]);
    expect(t.current()).toMatchObject({ id: t.owner.id, status: "active" });
    expect(t.runs().find((r) => r.id === t.stuck.id)).toMatchObject({
      status: "cancelled",
    });
    // The recovery fact reaches the session itself and, for another standing
    // session, PM Ops.
    const recipients = t.f.store
      .listNotifications({ project_id: t.f.project })
      .filter((n) => n.event_id === fact?.id)
      .map((n) => n.recipient);
    expect(recipients).toEqual(
      expect.arrayContaining([
        { kind: "assignment", assignment_id: t.owner.id },
      ]),
    );
    expect(recipients.some((r) => r.kind === "pm_ops")).toBe(kind !== "ops");
    // A fresh session (provisioned anew: the old reference was dropped)
    // picks the pending work up under the same Assignment.
    await t.pass();
    const next = t.runs().filter((r) => !earlier.has(r.id));
    expect(next).toHaveLength(1);
    expect(next[0]?.status).not.toBe("cancelled");
    expect(t.f.options.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        run: expect.objectContaining({ id: next[0]?.id }),
      }),
    );
    // Replacing the session is not repeated while the new one starts.
    t.terminal.state = "alive";
    for (let i = 0; i < 4; i++) await t.pass();
    expect(t.events(recovered(kind))).toHaveLength(1);
    expect(
      t.runs().filter((r) => !["cancelled", "completed"].includes(r.status)),
    ).toHaveLength(1);
  },
);

test("a live terminal is never replaced, busy or idle; a session calling Card MCP is not even probed", async () => {
  for (const state of ["alive", "working"] as const) {
    const t = setup();
    t.terminal.state = state;
    for (let i = 0; i < 6; i++) await t.pass();
    expect(t.events("standing_host_ops_recovered")).toHaveLength(0);
    expect(t.runs()).toMatchObject([{ id: t.stuck.id, status: "running" }]);
    expect(t.current()?.runtime_ref).toEqual(t.ref);
    close?.();
    close = undefined;
  }
  const t = setup();
  t.terminal.state = "finished";
  const touch = () =>
    t.f.store.uow.run((tx) => {
      const a = tx.assignments.get(t.f.project, t.owner.id);
      if (a)
        tx.assignments.put(t.f.project, {
          ...a,
          last_mcp_activity_at: t.f.clock.now(),
        });
    });
  for (let i = 0; i < 6; i++) {
    touch();
    await t.pass(20 * SEC);
  }
  expect(t.probes()).toBe(0);
  expect(t.events("standing_host_ops_recovered")).toHaveLength(0);
});

test("a terminal seen alive again between two sightings needs a fresh confirmation", async () => {
  const t = setup();
  t.terminal.state = "finished";
  await t.pass();
  await t.pass();
  t.terminal.state = "alive";
  await t.pass();
  t.terminal.state = "finished";
  await t.pass();
  expect(t.events("standing_host_ops_recovered")).toHaveLength(0);
  await t.pass();
  expect(t.events("standing_host_ops_recovered")).toHaveLength(1);
});

test("a session whose retirement already owns the terminal is left to it", async () => {
  const t = setup();
  t.terminal.state = "finished";
  t.f.store.uow.run((tx) => {
    const a = tx.assignments.get(t.f.project, t.owner.id);
    if (a)
      tx.assignments.put(t.f.project, {
        ...a,
        idle_retirement: {
          phase: "stopping",
          runtime_ref: t.ref,
          started_at: t.f.clock.now(),
          threshold_minutes: 30,
          failures: 0,
        },
      });
  });
  for (let i = 0; i < 4; i++) await t.pass();
  expect(t.events("standing_host_ops_recovered")).toHaveLength(0);
  expect(t.runs()).toMatchObject([{ id: t.stuck.id, status: "running" }]);
});

test("bells that keep failing into the same running turn back off instead of retrying every few seconds", async () => {
  const t = setup();
  // hc still lists the terminal, but every send into it fails.
  vi.mocked(t.f.runtime.wake).mockResolvedValue({
    ok: false,
    error: { code: "runtime_not_found", message: "gone" },
  });
  const wakes = () =>
    vi
      .mocked(t.f.runtime.wake)
      .mock.calls.filter(([r]) => r.terminal_ref === t.ref.terminal_ref).length;
  // A new bell for the session every 2.5 seconds, for two minutes.
  for (let i = 0; i < 48; i++) {
    t.f.apply((s, a, p) =>
      postComment(
        s,
        a,
        {
          card_id: t.f.target.card.id,
          body: `@${t.owner.id} check ${i}`,
          mentions: [t.owner.id],
        },
        p,
      ),
    );
    await t.pass(2.5 * SEC);
  }
  // Two failures in a row, then one retry per backoff step (1 and 2 minutes).
  expect(wakes()).toBeLessThanOrEqual(4);
  expect(wakes()).toBeGreaterThanOrEqual(2);
  expect(t.runs()).toMatchObject([{ id: t.stuck.id, status: "running" }]);
  // A send that succeeds again ends the backoff at once.
  vi.mocked(t.f.runtime.wake).mockResolvedValue({
    ok: true,
    value: { sent: true },
  });
  await t.pass(5 * 60 * SEC);
  const after = wakes();
  t.f.apply((s, a, p) =>
    postComment(
      s,
      a,
      {
        card_id: t.f.target.card.id,
        body: `@${t.owner.id} again`,
        mentions: [t.owner.id],
      },
      p,
    ),
  );
  await t.pass(SEC);
  expect(wakes()).toBe(after + 1);
});
