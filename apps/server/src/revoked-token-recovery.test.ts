import {
  type Assignment,
  hostOpsPending,
  REVOKED_TOKEN_USE_EVENTS,
  type Run,
} from "@cardigan/domain";
import { recordRevokedTokenSighting } from "@cardigan/host";
import { expect, test, vi } from "vitest";
import { setup } from "../test-support/dispatch-stalls.js";

// C-923 replay of sensen A-1550: after a restart the PM Ops' revoked Token
// kept calling Card MCP. The endpoint records it once; the host patrol ends
// the old terminal or restarts the session itself, with no human or Ops step.

const MIN = 60_000;
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture");
  return value;
}

function pmOps() {
  const f = setup();
  const created = f.pm();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, { ...created, standing_mode: "ops" }),
  );
  const pm = required(f.state().assignments.find((a) => a.id === created.id));
  const turn = f.session(pm, true);
  const current = () =>
    required(f.state().assignments.find((a) => a.id === pm.id));
  const old = f.store.issueToken({
    project_id: f.project,
    assignment_id: pm.id,
    role: { role_version: 1, allowed_tools: ["whoami"] },
  }).record;
  f.store.revokeToken(old.id);
  const revokedAt = f.clock.now();
  f.skipEvents();
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const sight = () => {
    const now = Date.parse(f.clock.now());
    return recordRevokedTokenSighting(f.store, f.clock, f.project, {
      assignment_id: pm.id,
      token_id: old.id,
      revoked_at: revokedAt,
      requests: 3,
      first_at: new Date(now - 2 * MIN).toISOString(),
      last_at: new Date(now).toISOString(),
    });
  };
  return { f, pm, turn, old, current, events, sight };
}

test("a stuck PM Ops whose refusals never stop is restarted by the system", async () => {
  const { f, pm, events, current, sight } = pmOps();
  const ref = required(current().runtime_ref ?? undefined);
  f.advance(10 * MIN);
  expect(sight()).toBe(true);
  // One detection per Token, however often the endpoint reports it.
  expect(sight()).toBe(false);
  expect(events(REVOKED_TOKEN_USE_EVENTS.detected)).toHaveLength(1);
  await f.service.tick();
  const handled = events(REVOKED_TOKEN_USE_EVENTS.handled);
  expect(handled).toHaveLength(1);
  expect(handled[0]?.payload).toMatchObject({
    action: "restart_session",
    assignment_id: pm.id,
  });
  const taken = events("host_ops_action_taken").filter(
    (e) => (e.payload as { assignment_id?: string }).assignment_id === pm.id,
  );
  expect(taken).toHaveLength(1);
  expect(taken[0]?.payload).toMatchObject({
    tool: "host_ops_restart_standing_pm",
    standing_pm_stall: true,
  });
  // The existing restart proves the old terminal exited, then relaunches.
  await vi.waitFor(async () => {
    f.advance(30_000);
    await f.service.tick();
    expect(hostOpsPending(f.state().events, pm.id)).toBe(false);
  });
  expect(f.runtime.release).toHaveBeenCalledWith(
    expect.objectContaining({ terminal_ref: ref.terminal_ref }),
    expect.anything(),
  );
  // Settled: later patrols do nothing more for this Token.
  await f.service.tick();
  expect(events(REVOKED_TOKEN_USE_EVENTS.handled)).toHaveLength(1);
});

test("an old terminal named by its launch record is released; the session stays", async () => {
  const { f, pm, turn, old, current, events, sight } = pmOps();
  const live = required(current().runtime_ref ?? undefined);
  const stale = { ...live, terminal_ref: "pm-ops-previous" };
  f.store.uow.run((tx) => {
    const run = required(tx.runs.get(f.project, turn.id));
    tx.runs.put(f.project, {
      ...run,
      launch_publication: {
        ...(run.launch_publication ?? {}),
        phase: "exited",
        token_id: old.id,
        runtime_ref: stale,
      },
    } as Run);
    // The current session keeps working on its own Token.
    const a = required(tx.assignments.get(f.project, pm.id));
    tx.assignments.put(f.project, {
      ...a,
      last_mcp_activity_at: new Date(
        Date.parse(f.clock.now()) + 10 * MIN,
      ).toISOString(),
    } as Assignment);
  });
  f.advance(10 * MIN);
  expect(sight()).toBe(true);
  vi.mocked(f.runtime.release).mockClear();
  await f.service.tick();
  expect(f.runtime.release).toHaveBeenCalledWith(
    expect.objectContaining({ terminal_ref: "pm-ops-previous" }),
    { force: true },
  );
  expect(f.runtime.release).not.toHaveBeenCalledWith(
    expect.objectContaining({ terminal_ref: live.terminal_ref }),
    expect.anything(),
  );
  expect(events(REVOKED_TOKEN_USE_EVENTS.handled)[0]?.payload).toMatchObject({
    action: "release_old_terminal",
    released: true,
    token_id: old.id,
  });
  expect(hostOpsPending(f.state().events, pm.id)).toBe(false);
  expect(current().runtime_ref).toEqual(live);
});

test("a work-item session is not a standing session and is not recorded", () => {
  const { f } = pmOps();
  const coder = f.target.assignment;
  const token = f.store.issueToken({
    project_id: f.project,
    assignment_id: coder.id,
    role: { role_version: 1, allowed_tools: ["whoami"] },
  }).record;
  expect(
    recordRevokedTokenSighting(f.store, f.clock, f.project, {
      assignment_id: coder.id,
      token_id: token.id,
      revoked_at: f.clock.now(),
      requests: 3,
      first_at: f.clock.now(),
      last_at: f.clock.now(),
    }),
  ).toBe(false);
});
