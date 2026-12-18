import {
  type Assignment,
  createHostOpsAssignment,
  type HarnessActivity,
  HOST_OPS_ROLE_TOOLS,
  type PromptObservation,
  type Run,
  type Runtime,
  type RuntimeRef,
} from "@cardigan/domain";
import type {
  HarnessActivityInspection,
  UpstreamModelProbe,
} from "@cardigan/host";
import { probeUpstreamModel } from "@cardigan/host";
import {
  type LaunchConfig,
  parseLaunchConfig,
  resolveProfile,
} from "@cardigan/roles";
import { afterEach, expect, test, vi } from "vitest";
import { boundPrompt } from "../../../packages/runtime-herdr/src/bound-prompt.js";
import { dispatchFixture } from "../test-support/dispatch.js";
import { Dispatcher } from "./dispatch.js";
import type { UpstreamOutageRecovery } from "./dispatch-upstream-outage.js";

const fixtures: ReturnType<typeof dispatchFixture>[] = [];
const dispatchers: Dispatcher[] = [];
afterEach(async () => {
  for (const d of dispatchers.splice(0)) await d.close();
  for (const f of fixtures.splice(0)) f.close();
  vi.restoreAllMocks();
});
const settle = async () => {
  for (let i = 0; i < 30; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

const launch = {
  providers: {
    relay: { api: "anthropic-messages", base_url: "https://relay.invalid" },
    official: {},
  },
  profiles: {
    "claude-opus-high": {
      harness: "claude-code",
      provider: "relay",
      model: "claude-opus",
    },
    "claude-official": { harness: "claude-code", provider: "official" },
    "codex-high": { harness: "codex" },
    "pi-deepseek-flash": {
      harness: "pi",
      provider: "deepseek",
      model: "deepseek-flash",
    },
  },
} as unknown as LaunchConfig;

/** C-1030: an hc terminal running Claude Code that shows `screen`. */
function claudeTerminal(
  address: string,
  binding: PromptObservation,
  screen: string,
) {
  return {
    exec: async (args: string[]) =>
      args[0] === "read"
        ? screen
        : JSON.stringify({
            address,
            state: "live",
            status: { state: "error" },
            labels: {
              project: binding.project_id,
              assignment: binding.assignment_id,
            },
            created_ms: 10,
            foreground: { name: "claude", pid: 10 },
          }),
  };
}

/**
 * C-821 field case: a relay without accounts; every Claude Code session of
 * that relay stops on `API Error: 503 No available accounts`.
 */
function outage(
  sessions = 2,
  error: "outage" | "disconnect" = "outage",
  /** C-928: a pi session, and a standing host-ops session (SEN A-1214). */
  session: {
    harness?: "pi";
    standing?: true;
    quietMs?: number;
    /** C-1014: the bell reached the session, which stopped before starting. */
    dispatched?: true;
    /** C-1014: the host's own probe over another launch configuration. */
    launch?: LaunchConfig;
    probe?: (
      profile: string,
      signal: AbortSignal,
    ) => Promise<UpstreamModelProbe>;
    /**
     * C-1030: the stuck sessions' terminal text, read through the real
     * bound-prompt check of a Claude Code worker instead of a fixed answer.
     */
    screen?: string;
  } = {},
) {
  const f = dispatchFixture();
  fixtures.push(f);
  const targets: { a: Assignment; run: Run }[] = [];
  if (session.standing)
    f.store.uow.run((tx) =>
      tx.roles.put(f.project, {
        role_id: "host_ops",
        role_version: 1,
        allowed_tools: HOST_OPS_ROLE_TOOLS,
        capabilities: [],
      }),
    );
  for (let n = 0; n < sessions; n++) {
    const assignment = session.standing
      ? f.apply((s, actor, p) => createHostOpsAssignment(s, actor, {}, p))
          .assignment
      : f.create().assignment;
    const run = f.session(assignment, false);
    f.store.uow.run((tx) =>
      tx.runs.put(f.project, {
        ...tx.runs.get(f.project, run.id)!,
        ...(session.harness === "pi"
          ? { harness: "pi", launch_profile_ref: "pi-deepseek-flash" }
          : { harness: "claude-code", launch_profile_ref: "claude-opus-high" }),
      }),
    );
    const a = f.state().assignments.find((x) => x.id === assignment.id)!;
    if (session.dispatched)
      f.store.uow.run((tx) => {
        const { started_at: _unused, ...current } = tx.runs.get(
          f.project,
          run.id,
        )!;
        tx.runs.put(f.project, {
          ...current,
          status: "dispatched",
          bell_delivery: {
            run_id: run.id,
            sent_at: f.clock.now(),
            ...(a.session_ref ? { session_ref: a.session_ref } : {}),
            ...(a.runtime_ref ? { runtime_ref: a.runtime_ref } : {}),
          },
        });
      });
    targets.push({ a, run });
  }
  const startedAt = f.clock.now();
  f.advance(session.quietMs ?? 16 * 60_000);
  const stuck = new Set(targets.map((t) => t.a.runtime_ref!.terminal_ref));
  const sent: string[] = [];
  const screen = session.screen;
  const observe = vi.fn(
    async (ref: { terminal_ref: string }, binding: PromptObservation) => ({
      ok: true as const,
      value: screen
        ? stuck.has(ref.terminal_ref) &&
          !!(await boundPrompt(
            claudeTerminal(ref.terminal_ref, binding, screen),
            ref as RuntimeRef,
            binding,
          ))
        : binding.require_upstream_error ===
            (error === "disconnect" ? "disconnect" : true) &&
          stuck.has(ref.terminal_ref),
    }),
  );
  const runtime = {
    status: vi.fn(async () => ({
      ok: true,
      value: { process: "alive", agent: "idle", observed_seq: 1 },
    })),
    observe_prompt: observe,
    wake: vi.fn<Runtime["wake"]>(async (ref, message, options) => {
      const bound = options?.prompt_binding;
      if (bound && !(await observe(ref, bound)).value)
        return { ok: true, value: { sent: false, withdrawn: true } };
      if (options?.before_send && !options.before_send())
        return { ok: true, value: { sent: false, withdrawn: true } };
      sent.push(message);
      // The resumed session clears the error and works again.
      stuck.delete(ref.terminal_ref);
      return { ok: true, value: { sent: true } };
    }),
    release: vi.fn(),
  } as unknown as Runtime;
  let probe: UpstreamModelProbe = {
    ok: false,
    failure: "http_status",
    status: 503,
  };
  const probes = vi.fn(
    session.probe ?? (async (_profile: string, _signal: AbortSignal) => probe),
  );
  // Without any transcript progress the normal flow alerts every session.
  const inspection = vi.fn(async () => {
    const state = f.state();
    return new Map<Assignment["id"], HarnessActivityInspection>(
      targets.map(({ a, run }) => [
        a.id,
        {
          status: "stale",
          activity: {
            assignment_id: a.id,
            run_id: run.id,
            runtime_key: JSON.stringify(
              state.assignments.find((x) => x.id === a.id)?.runtime_ref,
            ),
            session_id: "fixture-session",
            source: `${session.harness ?? "claude-code"}:session_metadata`,
            stale_after_ms: 60_000,
            updated_at: startedAt,
          } satisfies HarnessActivity,
        },
      ]),
    );
  });
  const options = {
    store: f.store,
    runtime,
    clock: f.clock,
    snapshot: async () => ({ model: "fixture", agent_cli_version: "fixture" }),
    inactiveCancelAfterMs: 60 * 60_000,
    inspectHarnessActivity: inspection,
    upstreamOutage: {
      launch: () => session.launch ?? launch,
      probe: probes,
    },
  };
  const d = new Dispatcher(options);
  dispatchers.push(d);
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const tick = async (dispatcher = d) => {
    await dispatcher.tick();
    await settle();
    await (
      dispatcher as unknown as { upstreamOutage: UpstreamOutageRecovery }
    ).upstreamOutage.settled();
    await settle();
  };
  return {
    f,
    d,
    targets,
    runtime,
    sent,
    stuck,
    probes,
    tick,
    events,
    recover() {
      probe = { ok: true };
    },
    probeWith(next: UpstreamModelProbe) {
      probe = next;
    },
    /** The session answered over MCP, as a resumed session does. */
    active(a: Assignment) {
      f.store.uow.run((tx) =>
        tx.assignments.put(f.project, {
          ...tx.assignments.get(f.project, a.id)!,
          last_mcp_activity_at: f.clock.now(),
        }),
      );
    },
  };
}

test("C-821: a relay returning 503 No available accounts is one outage per provider, with no per-session alert or handoff", async () => {
  const t = outage(3);
  await t.tick();
  await t.tick();
  expect(t.events("run_inactive")).toEqual([]);
  expect(t.events("upstream_outage_started")).toHaveLength(1);
  expect(t.events("upstream_outage_started")[0]?.payload).toMatchObject({
    provider: "relay",
  });
  expect(t.events("upstream_outage_session_added")).toHaveLength(3);
  expect(t.f.state().human_actions).toEqual([]);
  const ids = new Set(
    t.f
      .state()
      .events.filter((e) => e.type.startsWith("upstream_outage"))
      .map((e) => e.id),
  );
  expect(
    t.f.store
      .listNotifications({ project_id: t.f.project })
      .filter((n) => ids.has(n.event_id)),
  ).toEqual([]);
  // The line diagnosis on the health view names the outage.
  expect(t.runtime.release).not.toHaveBeenCalled();
});

test("C-821: after the relay recovers every stopped session gets one resume message and continues", async () => {
  const t = outage(2);
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.probes).toHaveBeenCalledWith(
    "claude-opus-high",
    expect.any(AbortSignal),
  );
  expect(t.events("upstream_outage_resolved")).toEqual([]);
  expect(t.sent).toEqual([]);
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_resolved")).toHaveLength(1);
  await t.tick();
  expect(t.sent).toHaveLength(2);
  for (const message of t.sent) {
    expect(message).toMatch(
      /^模型服务 relay 在 \d\d:\d\dZ 到 \d\d:\d\dZ 中断，现已恢复。请从中断处继续当前 R-\d+ 的工作。$/u,
    );
  }
  expect(
    t.events("upstream_outage_resume").map((e) => e.payload),
  ).toMatchObject([{ result: "sent" }, { result: "sent" }]);
  expect(t.stuck.size).toBe(0);
  // The same Run never gets a second message, even after a restart.
  const again = new Dispatcher({
    ...(t.d.options as ConstructorParameters<typeof Dispatcher>[0]),
  });
  dispatchers.push(again);
  await t.tick(again);
  await t.tick();
  expect(t.sent).toHaveLength(2);
  for (const { run } of t.targets)
    expect(t.f.state().runs.find((r) => r.id === run.id)?.status).toBe(
      "running",
    );
});

test("C-821: a session that left the error screen before recovery is not messaged", async () => {
  const t = outage(2);
  await t.tick();
  const [first] = t.targets;
  t.stuck.delete(first!.a.runtime_ref!.terminal_ref);
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  await t.tick();
  expect(t.sent).toHaveLength(1);
  expect(
    t
      .events("upstream_outage_resume")
      .map((e) => [
        (e.payload as { run_id: string }).run_id,
        (e.payload as { result: string }).result,
      ]),
  ).toEqual(
    expect.arrayContaining([
      [first!.run.id, "skipped"],
      [t.targets[1]!.run.id, "sent"],
    ]),
  );
});

test("C-821: a long outage reminds Needs You once with the affected employees and other launch profiles", async () => {
  const t = outage(2);
  await t.tick();
  for (let m = 0; m < 32; m++) {
    t.f.advance(61_000);
    await t.tick();
  }
  const actions = t.f.state().human_actions;
  expect(actions).toHaveLength(1);
  expect(actions[0]?.status).toBe("open");
  for (const { a } of t.targets)
    expect(actions[0]?.instructions).toContain(a.id);
  expect(actions[0]?.instructions).toContain(
    "可临时切换的启动配置：claude-official、codex-high、pi-deepseek-flash。",
  );
  expect(t.events("upstream_outage_reminded")).toHaveLength(1);
  // Held sessions are neither alerted nor stopped while waiting.
  expect(t.events("run_inactive")).toEqual([]);
  expect(t.runtime.release).not.toHaveBeenCalled();
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  expect(t.f.state().human_actions[0]?.status).toBe("cancelled");
});

test("C-821: a session already alerted as inactive still joins the outage and is resumed", async () => {
  const t = outage(1);
  const [{ a, run }] = t.targets as [{ a: Assignment; run: Run }];
  t.f.store.uow.run((tx) =>
    tx.events.append(t.f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(t.f.project),
      type: "run_inactive",
      actor: { kind: "system", project_id: t.f.project },
      payload: {
        assignment_id: a.id,
        run_id: run.id,
        reason: "mcp_inactivity",
      },
      created_at: t.f.clock.now(),
    }),
  );
  await t.tick();
  expect(t.events("upstream_outage_session_added")).toHaveLength(1);
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  await t.tick();
  expect(t.sent).toHaveLength(1);
});

/**
 * C-842 field case: the relay is fine, but one Claude Code turn ended with
 * `API Error: Connection lost mid-response` and the CLI sat at its empty
 * editor while the Run stayed running.
 */
test("C-842: a session stopped on a dropped connection is resumed once the provider answers, with a timeline record and no alert", async () => {
  const t = outage(1, "disconnect");
  t.recover();
  await t.tick();
  await t.tick();
  await t.tick();
  expect(t.events("run_inactive")).toEqual([]);
  expect(t.events("upstream_outage_started")[0]?.payload).toMatchObject({
    provider: "relay",
    cause: "disconnect",
  });
  expect(t.events("upstream_outage_session_added")[0]?.payload).toMatchObject({
    error: "disconnect",
  });
  expect(t.probes).toHaveBeenCalledOnce();
  expect(t.events("upstream_outage_resolved")).toHaveLength(1);
  expect(t.sent).toEqual([
    `上一条回复因与模型服务 relay 的连接中断没有完成，服务现在可用。请从中断处继续当前 ${t.targets[0]!.run.id} 的工作。`,
  ]);
  const timeline = t.f.state().timeline.map((e) => e.body);
  expect(timeline).toEqual(
    expect.arrayContaining([
      expect.stringContaining("连接在回复中途断开（本轮第 1 次"),
      expect.stringContaining("连接中断后停住，服务现在可用"),
    ]),
  );
  expect(t.f.state().human_actions).toEqual([]);
  expect(t.runtime.release).not.toHaveBeenCalled();
});

/**
 * C-1030 field case: C-1029 A-2973 (R-15388) stopped on the newer wording of
 * a dropped connection, with the resend placeholder in its empty editor.
 */
const r15388 = [
  "● 正在实现。",
  "● API Error: The response stopped arriving. The response above may be incomplete.",
  "─".repeat(20),
  "❯ Resend your message to try again",
  "─".repeat(20),
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

test("C-1030: the R-15388 screen is a dropped connection: no resume while the relay fails, one resume once it answers", async () => {
  const t = outage(1, "disconnect", { screen: r15388 });
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_started")[0]?.payload).toMatchObject({
    provider: "relay",
    cause: "disconnect",
  });
  expect(t.events("upstream_outage_session_added")[0]?.payload).toMatchObject({
    error: "disconnect",
  });
  expect(t.sent).toEqual([]);
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  await t.tick();
  expect(t.events("upstream_outage_resolved")).toHaveLength(1);
  expect(t.sent).toEqual([
    `上一条回复因与模型服务 relay 的连接中断没有完成，服务现在可用。请从中断处继续当前 ${t.targets[0]!.run.id} 的工作。`,
  ]);
  expect(t.events("run_inactive")).toEqual([]);
});

test.each([
  [
    "a safeguards refusal",
    "⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]",
  ],
  ["used-up credit", "● API Error: 402 Insufficient credit balance"],
  ["an authentication error", "● API Error: 401 Invalid bearer token"],
])(
  "C-1030: %s under the same placeholder is no dropped connection and gets no resume",
  async (_name, error) => {
    const t = outage(1, "disconnect", {
      screen: r15388.replace(
        "● API Error: The response stopped arriving. The response above may be incomplete.",
        error,
      ),
    });
    t.recover();
    await t.tick();
    await t.tick();
    expect(t.events("upstream_outage_session_added")).toEqual([]);
    expect(t.sent).toEqual([]);
  },
);

test("C-842: no resume while the provider does not answer the probe", async () => {
  const t = outage(1, "disconnect");
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_session_added")).toHaveLength(1);
  expect(t.events("upstream_outage_resolved")).toEqual([]);
  expect(t.sent).toEqual([]);
  expect(t.events("run_inactive")).toEqual([]);
});

test("C-842: repeated disconnects of one Run are resumed up to the limit, then the inactivity flow alerts host ops instead of resending", async () => {
  const t = outage(1, "disconnect");
  const terminal = t.targets[0]!.a.runtime_ref!.terminal_ref;
  t.recover();
  await t.tick();
  await t.tick();
  await t.tick();
  expect(t.sent).toHaveLength(1);
  // It drops again after the resume window.
  t.stuck.add(terminal);
  t.f.advance(11 * 60_000);
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  await t.tick();
  expect(t.events("upstream_outage_session_added")).toHaveLength(2);
  expect(t.sent).toHaveLength(2);
  expect(t.events("run_inactive")).toEqual([]);
  // The third drop is past the default limit of two.
  t.stuck.add(terminal);
  t.f.advance(11 * 60_000);
  await t.tick();
  await t.tick();
  expect(t.events("upstream_outage_session_added")).toHaveLength(2);
  expect(t.sent).toHaveLength(2);
  expect(t.events("run_inactive")).toHaveLength(1);
  expect(t.events("run_inactive")[0]?.payload).toMatchObject({
    run_id: t.targets[0]!.run.id,
    reason: "mcp_inactivity",
  });
  for (let m = 0; m < 3; m++) {
    t.f.advance(61_000);
    await t.tick();
  }
  expect(t.sent).toHaveLength(2);
});

test("C-842: a disconnect client recovery already took is left to it", async () => {
  const t = outage(1, "disconnect");
  const [{ a, run }] = t.targets as [{ a: Assignment; run: Run }];
  t.f.store.uow.run((tx) =>
    tx.events.append(t.f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(t.f.project),
      type: "client_resume_claimed",
      actor: { kind: "system", project_id: t.f.project },
      payload: { assignment_id: a.id, run_id: run.id },
      created_at: t.f.clock.now(),
    }),
  );
  t.recover();
  await t.tick();
  await t.tick();
  expect(t.events("upstream_outage_session_added")).toEqual([]);
  expect(t.sent).toEqual([]);
  expect(t.events("run_inactive")).toHaveLength(1);
});

/**
 * C-928 field case (SEN A-1214, standing host ops on pi with deepseek-flash):
 * pi gave up after "Error: Retry failed after 3 attempts: Connection error."
 * and sat at its empty editor; nothing recognized it, so the session stayed
 * silent until the 30-minute inactivity stop and a manual restart.
 */
test.each([
  ["a work item session", {}],
  ["a standing host-ops session", { standing: true }],
] as const)(
  "C-928: %s on pi stopped on a connection error is resumed in place once the provider answers",
  async (_name, kind) => {
    const t = outage(1, "disconnect", { harness: "pi", ...kind });
    const [{ a, run }] = t.targets as [{ a: Assignment; run: Run }];
    expect(a.scope).toBe("standing" in kind ? "standing" : "work_item");
    if ("standing" in kind) expect(a.role_id).toBe("host_ops");
    await t.tick();
    // The screen check asks pi's own binding for a dropped connection.
    expect(t.runtime.observe_prompt).toHaveBeenCalledWith(
      a.runtime_ref,
      expect.objectContaining({
        harness: "pi",
        assignment_id: a.id,
        require_upstream_error: "disconnect",
      }),
    );
    expect(t.events("run_inactive")).toEqual([]);
    expect(t.events("upstream_outage_started")[0]?.payload).toMatchObject({
      provider: "deepseek",
      cause: "disconnect",
    });
    expect(t.events("upstream_outage_session_added")[0]?.payload).toMatchObject(
      {
        run_id: run.id,
        profile: "pi-deepseek-flash",
        error: "disconnect",
      },
    );
    expect(t.sent).toEqual([]);
    t.recover();
    t.f.advance(61_000);
    await t.tick();
    await t.tick();
    expect(t.probes).toHaveBeenCalledWith(
      "pi-deepseek-flash",
      expect.any(AbortSignal),
    );
    expect(t.sent).toEqual([
      `上一条回复因与模型服务 deepseek 的连接中断没有完成，服务现在可用。请从中断处继续当前 ${run.id} 的工作。`,
    ]);
    expect(
      t.events("upstream_outage_resume").map((e) => e.payload),
    ).toMatchObject([{ run_id: run.id, result: "sent" }]);
    // Resumed in place: no inactivity stop, release or restart.
    expect(t.events("run_inactive")).toEqual([]);
    expect(t.runtime.release).not.toHaveBeenCalled();
    expect(t.f.state().runs.find((r) => r.id === run.id)?.status).toBe(
      "running",
    );
  },
);

test("C-928: pi's screen is checked after one quiet minute, long before the inactivity alert", async () => {
  const t = outage(1, "disconnect", { harness: "pi", quietMs: 30_000 });
  const [{ run }] = t.targets as [{ a: Assignment; run: Run }];
  t.recover();
  // Still within its first quiet minute: no screen read yet.
  await t.tick();
  expect(t.runtime.observe_prompt).not.toHaveBeenCalled();
  t.f.advance(31_000);
  await t.tick();
  // pi is only asked for its dropped connection, never an outage.
  expect(t.runtime.observe_prompt).toHaveBeenCalledTimes(1);
  expect(t.runtime.observe_prompt).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      harness: "pi",
      require_upstream_error: "disconnect",
    }),
  );
  expect(t.events("upstream_outage_session_added")).toHaveLength(1);
  await t.tick();
  await t.tick();
  expect(t.sent).toEqual([
    `上一条回复因与模型服务 deepseek 的连接中断没有完成，服务现在可用。请从中断处继续当前 ${run.id} 的工作。`,
  ]);
  expect(t.events("run_inactive")).toEqual([]);
});

test("C-928: a quiet pi session that is not stopped on a connection error is left to the inactivity flow", async () => {
  const t = outage(1, "disconnect", { harness: "pi", quietMs: 61_000 });
  t.stuck.clear();
  await t.tick();
  expect(t.runtime.observe_prompt).toHaveBeenCalledTimes(1);
  // One read per minute, not per tick.
  await t.tick();
  expect(t.runtime.observe_prompt).toHaveBeenCalledTimes(1);
  t.f.advance(61_000);
  await t.tick();
  expect(t.runtime.observe_prompt).toHaveBeenCalledTimes(2);
  expect(t.events("upstream_outage_session_added")).toEqual([]);
  expect(t.sent).toEqual([]);
});

test("C-928: Claude Code sessions are still read only at the inactivity alert", async () => {
  const t = outage(1, "disconnect", { quietMs: 2 * 60_000 });
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.runtime.observe_prompt).not.toHaveBeenCalled();
  expect(t.events("upstream_outage_session_added")).toEqual([]);
});

/**
 * C-1014 field case (12-14): claude-bp-of names its relay only in `env` and
 * maps the `opus` alias through ANTHROPIC_DEFAULT_OPUS_MODEL. The host's own
 * probe now reaches it, so the outage ends within one probe interval of the
 * relay answering again.
 */
test("C-1014: a relay named only in env is probed for real and its sessions are resumed within one probe interval of recovery", async () => {
  const gs66 = parseLaunchConfig({
    providers: {
      "claude-bp-of": {
        harness: "claude-code",
        env: {
          ANTHROPIC_BASE_URL: "https://bp.example.invalid",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
        },
        secret_env: { ANTHROPIC_AUTH_TOKEN: "BP_OF_TOKEN" },
      },
    },
    profiles: {
      "claude-opus-high": {
        harness: "claude-code",
        provider: "claude-bp-of",
        model: "opus",
      },
    },
  });
  let up = false;
  const fetch = vi.fn(async () =>
    up
      ? Response.json({ content: [{ type: "text", text: "H" }] })
      : new Response("No available accounts", { status: 503 }),
  );
  const t = outage(2, "outage", {
    launch: gs66,
    probe: (profile, signal) =>
      probeUpstreamModel(
        resolveProfile(gs66, profile),
        { BP_OF_TOKEN: "fixture-bp-token" },
        undefined,
        { fetch: fetch as unknown as typeof globalThis.fetch, signal },
      ),
  });
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_started")[0]?.payload).toMatchObject({
    provider: "claude-bp-of",
  });
  expect(fetch).toHaveBeenCalled();
  expect((fetch.mock.calls[0] as unknown[])[0]).toBe(
    "https://bp.example.invalid/v1/messages",
  );
  expect(t.events("upstream_outage_resolved")).toEqual([]);
  up = true;
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_resolved")[0]?.payload).toMatchObject({
    evidence: "model_probe",
  });
  await t.tick();
  expect(t.sent).toHaveLength(2);
  expect(t.stuck.size).toBe(0);
  // Only the fixed failure classes reached the store, never the token or body.
  const stored = JSON.stringify(t.f.state().events);
  expect(stored).not.toContain("fixture-bp-token");
  expect(stored).not.toContain("No available accounts");
});

test("C-1014: without a probe endpoint one stopped session gets a trial resume per interval; its activity resolves the outage and the rest are resumed", async () => {
  const t = outage(2);
  t.probeWith({ ok: false, failure: "not_configured" });
  const [first, second] = t.targets as [
    { a: Assignment; run: Run },
    { a: Assignment; run: Run },
  ];
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  // Not before the trial interval.
  expect(t.sent).toEqual([]);
  expect(t.events("upstream_outage_trial")).toEqual([]);
  t.f.advance(9 * 60_000);
  await t.tick();
  expect(t.sent).toEqual([
    expect.stringMatching(
      new RegExp(
        `^模型服务 relay 自 \\d\\d:\\d\\dZ 中断，系统无法直接探测是否恢复，先试着接续一次。请从中断处继续当前 ${first.run.id} 的工作。$`,
        "u",
      ),
    ),
  ]);
  expect(t.events("upstream_outage_trial").map((e) => e.payload)).toMatchObject(
    [{ run_id: first.run.id, result: "sent" }],
  );
  // The relay is still down: the session stops on the error again.
  t.stuck.add(first.a.runtime_ref!.terminal_ref);
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_resolved")).toEqual([]);
  expect(t.sent).toHaveLength(1);
  // The next interval tries the session not tried yet.
  t.f.advance(9 * 60_000);
  await t.tick();
  expect(t.sent).toHaveLength(2);
  expect(t.sent[1]).toContain(second.run.id);
  expect(t.events("upstream_outage_resolved")).toEqual([]);
  // It answers this time.
  t.f.advance(5_000);
  t.active(second.a);
  t.f.advance(61_000);
  await t.tick();
  expect(t.events("upstream_outage_resolved")[0]?.payload).toMatchObject({
    evidence: "session_activity",
  });
  await t.tick();
  // The other stopped session is resumed; the working one is left alone.
  expect(t.sent).toHaveLength(3);
  expect(t.sent[2]).toMatch(
    new RegExp(`现已恢复。请从中断处继续当前 ${first.run.id} 的工作。$`, "u"),
  );
  expect(
    t
      .events("upstream_outage_resume")
      .map((e) => [
        (e.payload as { run_id: string }).run_id,
        (e.payload as { result: string }).result,
      ]),
  ).toEqual(
    expect.arrayContaining([
      [first.run.id, "sent"],
      [second.run.id, "skipped"],
    ]),
  );
  expect(t.events("run_inactive")).toEqual([]);
  expect(t.stuck.size).toBe(0);
});

test("C-1014: a provider that is probed but still failing gets no trial resume", async () => {
  const t = outage(1);
  await t.tick();
  for (let m = 0; m < 12; m++) {
    t.f.advance(61_000);
    await t.tick();
  }
  expect(t.events("upstream_outage_trial")).toEqual([]);
  expect(t.sent).toEqual([]);
});

/**
 * C-1014 field case (CDG A-2914, R-15103): the bell reached the session,
 * which hit the relay's 503 before it could start. The Run stayed
 * dispatched, never joined the outage, got no resume and sat for 157 minutes.
 */
test("C-1014: a dispatched Run whose session stopped on the error before starting joins the outage, waits without bell retries or stall alerts, and is resumed", async () => {
  const t = outage(1, "outage", { dispatched: true, quietMs: 2 * 60_000 });
  const [{ run }] = t.targets as [{ a: Assignment; run: Run }];
  expect(t.f.state().runs.find((r) => r.id === run.id)?.status).toBe(
    "dispatched",
  );
  await t.tick();
  expect(t.events("upstream_outage_session_added")[0]?.payload).toMatchObject({
    run_id: run.id,
    provider: "relay",
  });
  // Past the dispatch timeout the Run is left to its outage.
  for (let m = 0; m < 12; m++) {
    t.f.advance(61_000);
    await t.tick();
  }
  expect(t.sent).toEqual([]);
  expect(t.events("bell_receipt_missing")).toEqual([]);
  expect(t.events("run_dispatch_stalled")).toEqual([]);
  expect(t.runtime.release).not.toHaveBeenCalled();
  t.recover();
  t.f.advance(61_000);
  await t.tick();
  await t.tick();
  expect(t.sent).toEqual([
    expect.stringMatching(
      new RegExp(`现已恢复。请从中断处继续当前 ${run.id} 的工作。$`, "u"),
    ),
  ]);
  expect(
    t.events("upstream_outage_resume").map((e) => e.payload),
  ).toMatchObject([{ run_id: run.id, result: "sent" }]);
});

test("C-1014: a dispatched Run that answered its bell is not read for an outage", async () => {
  const t = outage(1, "outage", { dispatched: true, quietMs: 2 * 60_000 });
  const [{ run }] = t.targets as [{ a: Assignment; run: Run }];
  t.f.store.uow.run((tx) => {
    const current = tx.runs.get(t.f.project, run.id)!;
    tx.runs.put(t.f.project, {
      ...current,
      bell_delivery: {
        ...current.bell_delivery!,
        received_at: t.f.clock.now(),
      },
    });
  });
  await t.tick();
  expect(t.runtime.observe_prompt).not.toHaveBeenCalled();
  expect(t.events("upstream_outage_session_added")).toEqual([]);
});
