import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  HarnessActivity,
  PromptObservation,
  Runtime,
} from "@cardigan/domain";
import { readSessionContexts } from "@cardigan/host";
import type { LaunchConfig } from "@cardigan/roles";
import { beginBellAttempt } from "@cardigan/store";
import { expect, test, vi } from "vitest";
import { boundPrompt } from "../../../packages/runtime-herdr/src/bound-prompt.js";
import { stalledTranscript } from "../test-support/dispatch.js";
import { setup } from "../test-support/dispatch-stalls.js";
import { ClientRecovery } from "./dispatch-client-recovery.js";

function disconnected(harness: "codex" | "claude-code") {
  const f = setup(),
    a = f.target.assignment;
  const r = f.session(a, false);
  f.store.uow.run((tx) => {
    tx.runs.put(f.project, { ...tx.runs.get(f.project, r.id)!, harness });
    tx.assignments.put(f.project, {
      ...tx.assignments.get(f.project, a.id)!,
      session_ref: "fixture-session",
    });
  });
  f.advance(45000);
  const original: HarnessActivity = {
    ...stalledTranscript(f.state(), a.id)!,
    error: harness === "codex" ? "stream_disconnected" : "unclassified",
    updated_at: f.clock.now(),
  };
  let sample: HarnessActivity | undefined = original;
  const runtime = {
    ...f.runtime,
    observe_prompt: vi.fn<NonNullable<Runtime["observe_prompt"]>>(async () => ({
      ok: true as const,
      value: true,
    })),
    wake: vi.fn<Runtime["wake"]>(async (_ref, _msg, guard) => {
      expect(guard?.before_send?.()).toBe(true);
      return { ok: true, value: { sent: true } };
    }),
  };
  const service = () =>
    new ClientRecovery(
      { ...f.options, runtime, harnessActivity: () => sample },
      f.clock,
      () => false,
    );
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  return {
    f,
    a,
    r,
    original,
    runtime,
    service,
    events,
    setSample(s: HarnessActivity | undefined) {
      sample = s;
    },
  };
}

test.each(["codex", "claude-code"] as const)(
  "%s disconnect: same running Run, one durable send, then one ops handoff once the progress wait passes",
  async (harness) => {
    const { f, a, r, runtime, service, events } = disconnected(harness);
    await service().tick(f.state());
    expect(runtime.wake).toHaveBeenCalledTimes(1);
    expect(runtime.observe_prompt).toHaveBeenCalledWith(f.refFor(a), {
      project_id: f.project,
      assignment_id: a.id,
      harness,
      ...(harness === "claude-code" ? { require_disconnect: true } : {}),
    });
    expect(events("client_resume_sent")).toHaveLength(1);
    await service().tick(f.state()); // Service restart cannot mint another send budget.
    // C-1030: one patrol interval without output is not "no progress".
    f.advance(60000);
    await service().tick(f.state());
    expect(events("client_resume_attention")).toEqual([]);
    f.advance(4 * 60000);
    await service().tick(f.state());
    await service().tick(f.state());
    expect(runtime.wake).toHaveBeenCalledTimes(1);
    expect(events("client_resume_attention")).toHaveLength(1);
    expect(events("client_resume_attention")[0]?.payload).toMatchObject({
      reason: expect.stringContaining("5 分钟内仍无本轮新进展"),
    });
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: f.ops.id })
        .some((n) => n.event_id === events("client_resume_attention")[0]?.id),
    ).toBe(true);
    expect(f.latest()).toMatchObject({ id: r.id, status: "running" });
    expect(runtime.release).not.toHaveBeenCalled();
  },
);

test("C-842: a Run the upstream outage flow took is left to that flow", async () => {
  const { f, a, r, runtime, service, events } = disconnected("claude-code");
  f.store.uow.run((tx) => {
    const at = f.clock.now();
    const started = tx.ids.nextEventId();
    tx.events.append(f.project, {
      id: started,
      seq: tx.ids.nextEventSequence(f.project),
      type: "upstream_outage_started",
      actor: { kind: "system", project_id: f.project },
      payload: { provider: "relay", cause: "disconnect" },
      created_at: at,
    });
    tx.events.append(f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project),
      type: "upstream_outage_session_added",
      actor: { kind: "system", project_id: f.project },
      payload: {
        outage_id: started,
        provider: "relay",
        assignment_id: a.id,
        run_id: r.id,
        error: "disconnect",
      },
      created_at: at,
    });
  });
  await service().tick(f.state());
  expect(runtime.wake).not.toHaveBeenCalled();
  expect(events("client_resume_claimed")).toEqual([]);
});

test.each([
  "mcp",
  "waiting",
  "settled",
  "session",
  "hold",
  "stopping",
  "role_upgrade",
  "bell",
  "dependency",
  "attention",
])(
  "%s change before the send slot withdraws the continuation",
  async (race) => {
    const f = setup(),
      { assignment: a, item } = f.target,
      r = f.session(a, false);
    f.store.uow.run((tx) =>
      tx.runs.put(f.project, {
        ...tx.runs.get(f.project, r.id)!,
        harness: "codex",
      }),
    );
    f.advance(1000);
    const sample = {
      ...stalledTranscript(f.state(), a.id)!,
      error: "stream_disconnected" as const,
      updated_at: f.clock.now(),
    };
    const dependency = race === "dependency" ? f.create().card : undefined;
    const notice =
      race === "bell"
        ? f.event("fixture_bell", {}, a, item.card_id)
        : undefined;
    const runtime = {
      ...f.runtime,
      observe_prompt: vi.fn(async () => ({ ok: true as const, value: true })),
      wake: vi.fn<Runtime["wake"]>(async (_ref, _msg, guard) => {
        if (race === "attention")
          f.event("client_resume_attention", { run_id: r.id });
        f.store.uow.run((tx) => {
          const owner = tx.assignments.get(f.project, a.id)!;
          if (race === "hold" || race === "dependency") {
            const card = tx.cards.get(f.project, item.card_id)!;
            tx.cards.put(
              f.project,
              race === "hold"
                ? {
                    ...card,
                    hold: {
                      reason: "fixture",
                      resume_condition: "review",
                      set_by: "human",
                      set_at: f.clock.now(),
                    },
                  }
                : { ...card, depends_on_cards: [dependency!.id] },
            );
          }
          if (race === "stopping")
            tx.assignments.put(f.project, {
              ...owner,
              idle_retirement: {
                phase: "stopping",
                runtime_ref: owner.runtime_ref!,
                started_at: f.clock.now(),
                threshold_minutes: 60,
                failures: 0,
              },
            });
          if (race === "role_upgrade")
            tx.assignments.put(f.project, {
              ...owner,
              role_upgrade: {
                role_version: owner.role_version + 1,
                previous_runtime_ref: owner.runtime_ref,
              },
            });
          if (notice) {
            const note = f.store
              .listNotifications({ project_id: f.project, assignment_id: a.id })
              .find((n) => n.event_id === notice.id)!;
            beginBellAttempt(f.store.database, {
              project_id: f.project,
              id: "in-flight",
              assignment_id: a.id,
              run_id: r.id,
              notification_ids: [note.id],
              started_at: f.clock.now(),
              lease_until: new Date(
                Date.parse(f.clock.now()) + 60000,
              ).toISOString(),
            });
          }
          if (race === "waiting")
            tx.work_items.put(f.project, {
              ...tx.work_items.get(f.project, item.id)!,
              status: "waiting_decision",
            });
          if (race === "mcp")
            tx.assignments.put(f.project, {
              ...owner,
              last_mcp_activity_at: f.clock.now(),
            });
          if (race === "settled")
            tx.runs.put(f.project, {
              ...tx.runs.get(f.project, r.id)!,
              status: "completed",
            });
          if (race === "session")
            tx.assignments.put(f.project, { ...owner, session_ref: "other" });
        });
        expect(guard?.before_send?.()).toBe(false);
        return { ok: true, value: { sent: false, withdrawn: true } };
      }),
    };
    await new ClientRecovery(
      { ...f.options, runtime, harnessActivity: () => sample },
      f.clock,
      () => false,
    ).tick(f.state());
    expect(runtime.wake).toHaveBeenCalledOnce();
    expect(
      f.state().events.some((e) => e.type === "client_resume_claimed"),
    ).toBe(false);
  },
);

test.each(["screen", "metadata", "foreign_progress", "rebound", "expired"])(
  "%s unavailable after a durable claim: one handoff even after restart",
  async (mode) => {
    const { f, original, service, runtime, events, setSample } =
      disconnected("claude-code");
    await service().tick(f.state());
    runtime.observe_prompt.mockRejectedValue(new Error("unavailable"));
    f.advance(60_000);
    if (mode === "metadata") setSample(undefined);
    if (mode === "rebound") {
      f.store.uow.run((tx) =>
        tx.assignments.put(f.project, {
          ...tx.assignments.get(f.project, original.assignment_id)!,
          session_ref: "replacement",
          last_mcp_activity_at: f.clock.now(),
        }),
      );
    }
    if (mode === "expired") setSample({ ...original, stale_after_ms: 0 });
    if (mode === "foreign_progress") {
      const { error: _, ...progress } = original;
      setSample({
        ...progress,
        session_id: "different",
        updated_at: f.clock.now(),
      });
    }
    for (let i = 0; i < 5; i++) {
      await service().tick(f.state());
      f.advance(60_000);
    }
    expect(runtime.wake).toHaveBeenCalledOnce();
    expect(events("client_resume_sent")).toHaveLength(1);
    expect(events("client_resume_progressed")).toHaveLength(0);
    expect(events("client_resume_attention")).toHaveLength(1);
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: f.ops.id })
        .filter((n) => n.event_id === events("client_resume_attention")[0]?.id),
    ).toHaveLength(1);
  },
);

test("C-1030: attributable MCP progress closes the watch durably; a fresh disconnect after it gets the next resume", async () => {
  const { f, a, original, service, runtime, events, setSample } =
    disconnected("claude-code");
  await service().tick(f.state());
  f.advance(60_000);
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, {
      ...tx.assignments.get(f.project, a.id)!,
      last_mcp_activity_at: f.clock.now(),
    }),
  );
  await service().tick(f.state());
  setSample(undefined);
  f.advance(120_000);
  await service().tick(f.state());
  expect(events("client_resume_progressed")).toHaveLength(1);
  expect(events("client_resume_attention")).toHaveLength(0);
  // Fresh, attributed disconnect with the confirmed terminal screen in the same Run.
  setSample({ ...original, updated_at: f.clock.now() });
  await service().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledTimes(2);
  expect(events("client_resume_claimed")).toHaveLength(2);
  expect(events("client_resume_sent")).toHaveLength(2);
  expect(events("client_resume_attention")).toHaveLength(0);
  // A restart or a second patrol on the same evidence is no third send.
  f.advance(60_000);
  await service().tick(f.state());
  await service().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledTimes(2);
});

test("C-1030: new progress followed by another error between patrols is the next resume, after the progress is recorded", async () => {
  const { f, original, service, runtime, events, setSample } =
    disconnected("codex");
  await service().tick(f.state());
  f.advance(15000);
  const latestProgress = f.clock.now();
  f.advance(15000);
  setSample({
    ...original,
    model_output_at: latestProgress,
    updated_at: f.clock.now(),
  });
  f.advance(30000);
  await service().tick(f.state());
  expect(events("client_resume_progressed")[0]?.payload).toMatchObject({
    progress_at: latestProgress,
  });
  expect(runtime.wake).toHaveBeenCalledOnce();
  f.advance(60000);
  await service().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledTimes(2);
  expect(events("client_resume_attention")).toHaveLength(0);
});

test("two observers of the same unclaimed Run compete at the durable send boundary", async () => {
  const { f, runtime, service, events } = disconnected("codex");
  // Delay the second observation's response until after the first writer has
  // released the host lock. Both patrols used the same pre-claim snapshot.
  const observed = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const snapshot = f.state();
  runtime.observe_prompt.mockImplementationOnce(async () => {
    observed.resolve();
    await release.promise;
    return { ok: true, value: true };
  });
  const decisions: boolean[] = [];
  const typed = vi.fn();
  runtime.wake.mockImplementation(async (_ref, text, guard) => {
    const allowed = guard?.before_send?.() === true;
    decisions.push(allowed);
    if (allowed) typed(text);
    return {
      ok: true,
      value: allowed ? { sent: true } : { sent: false, withdrawn: true },
    };
  });
  const delayed = service().tick(snapshot);
  try {
    await observed.promise;
    await service().tick(snapshot);
  } finally {
    release.resolve();
    await delayed;
  }
  expect(runtime.observe_prompt).toHaveBeenCalledTimes(2);
  expect(decisions).toEqual([true, false]);
  expect(typed).toHaveBeenCalledTimes(1);
  expect(events("client_resume_claimed")).toHaveLength(1);
  expect(events("client_resume_sent")).toHaveLength(1);
});

test.each(["codex", "claude-code"] as const)(
  "%s transcript replay: distinguish the echoed resume from verified model output",
  async (harness) => {
    for (const resumed of [false, true]) {
      const { f, a, r, runtime, service, setSample, events } =
        disconnected(harness);
      const root = join(f.dataDir, "runs", f.project, a.id);
      const cwd = a.worktree_path ?? root;
      const codex = harness === "codex";
      const file = codex
        ? join(root, "codex/sessions/rollout-2026-01-01.jsonl")
        : join(root, "claude/projects/fixture/fixture-session.jsonl");
      await mkdir(dirname(file), { recursive: true });
      const record = (data: object) =>
        appendFile(
          file,
          `${JSON.stringify({ timestamp: f.clock.now(), ...(!codex ? { sessionId: "fixture-session", cwd } : {}), ...data })}\n`,
        );
      const patrol = async () => {
        const diagnostics = await readSessionContexts(
          f.state(),
          { execution: { mode: "local", dataDir: f.dataDir } },
          f.clock.now(),
        );
        const sample = diagnostics.find(
          (v) => v.assignment_id === a.id,
        )?.activity;
        expect(sample).toMatchObject({
          run_id: r.id,
          session_id: "fixture-session",
        });
        setSample(sample);
        await service().tick(f.state());
      };
      if (codex)
        await record({
          type: "session_meta",
          payload: { id: "fixture-session", cwd },
        });
      const fault = () =>
        record(
          codex
            ? {
                type: "event_msg",
                payload: {
                  type: "error",
                  codex_error_info: "stream_disconnected",
                },
              }
            : { type: "system", subtype: "api_error" },
        );
      await fault();
      await patrol();
      expect(runtime.wake).toHaveBeenCalledOnce();
      f.advance(1000);
      await record(
        codex
          ? {
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: `请继续当前 ${r.id} 未完成的工作。`,
                  },
                ],
              },
            }
          : { type: "user", message: { content: "continue" } },
      );
      if (codex) {
        await record({ type: "event_msg", payload: { type: "task_started" } });
        await record({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "tool-1",
            output: "fixture",
          },
        });
        await record({
          type: "event_msg",
          payload: { type: "token_count", info: {} },
        });
      }
      const at = f.clock.now();
      if (resumed) {
        await record(
          codex
            ? {
                type: "response_item",
                payload: {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Working" }],
                },
              }
            : {
                type: "assistant",
                message: { content: [{ type: "text", text: "Working" }] },
              },
        );
        f.advance(1000);
        await record(
          codex
            ? { type: "event_msg", payload: { type: "task_started" } }
            : { type: "user", message: { content: "continue" } },
        );
      }
      f.advance(60000);
      await patrol();
      // C-1030: without output, the handoff waits for the progress wait.
      expect(events("client_resume_attention")).toHaveLength(0);
      f.advance(4 * 60000);
      await patrol();
      expect(events("client_resume_progressed")).toHaveLength(resumed ? 1 : 0);
      expect(events("client_resume_attention")).toHaveLength(resumed ? 0 : 1);
      if (resumed) {
        expect(events("client_resume_progressed")[0]?.payload).toMatchObject({
          progress_at: at,
        });
        await fault();
      }
      // C-1030: the fault after verified output is resumed again; the
      // unresumed session stays with host ops.
      for (let i = 0; i < 3; i++) {
        f.advance(60000);
        await patrol();
      }
      expect(runtime.wake).toHaveBeenCalledTimes(resumed ? 2 : 1);
      expect(events("client_resume_attention")).toHaveLength(resumed ? 0 : 1);
      if (!resumed)
        expect(
          f.store
            .listNotifications({
              project_id: f.project,
              assignment_id: f.ops.id,
            })
            .filter(
              (n) => n.event_id === events("client_resume_attention")[0]?.id,
            ),
        ).toHaveLength(1);
    }
  },
);

test.each([
  "clear",
  "clear, unconfirmed",
  "still disconnected",
  "unreadable",
  "draft",
  "rebound",
])("screen-only worker after MCP progress: %s", async (mode) => {
  const { f, a, r, runtime, service, events, setSample } =
    disconnected("codex");
  setSample(undefined);
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, r.id)!,
      bell_delivery: {
        run_id: r.id,
        runtime_ref: f.refFor(a),
        session_ref: "fixture-session",
        sent_at: f.clock.now(),
        received_at: f.clock.now(),
      },
    }),
  );
  let screen = "disconnected";
  runtime.observe_prompt.mockImplementation(async (_ref, binding) => {
    if (screen === "unreadable") throw Error("unavailable");
    return {
      ok: true,
      value:
        binding.require_disconnect === true
          ? screen === "disconnected"
          : binding.require_disconnect === false && screen === "clear",
    };
  });
  f.advance(61000);
  await service().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledOnce();
  f.advance(60000);
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, {
      ...tx.assignments.get(f.project, a.id)!,
      last_mcp_activity_at: f.clock.now(),
    }),
  );
  const unconfirmed = mode === "clear, unconfirmed";
  if (unconfirmed)
    runtime.wake.mockImplementation(async (_ref, _msg, guard) => {
      expect(guard?.before_send?.()).toBe(true);
      return { ok: false, error: { code: "unavailable", message: "lost" } };
    });
  screen =
    mode === "still disconnected"
      ? "disconnected"
      : mode === "rebound" || unconfirmed
        ? "clear"
        : mode;
  await service().tick(f.state());
  expect(events("client_resume_progressed")).toHaveLength(1);
  expect(events("client_resume_screen_cleared")).toHaveLength(
    mode === "clear" || mode === "rebound" || unconfirmed ? 1 : 0,
  );
  if (mode === "rebound")
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, {
        ...tx.assignments.get(f.project, a.id)!,
        session_ref: "replacement",
      }),
    );
  f.advance(61000);
  await service().tick(f.state());
  expect(events("client_resume_attention")).toHaveLength(0);
  screen = "disconnected";
  for (let i = 0; i < 5; i++) {
    f.advance(60000);
    await service().tick(f.state());
  }
  // C-1030: only a verified clear -> disconnected transition after
  // progress earns the next resume; nothing else sends or alerts.
  const again = mode === "clear" || unconfirmed;
  expect(runtime.wake).toHaveBeenCalledTimes(again ? 2 : 1);
  expect(events("client_resume_claimed")).toHaveLength(again ? 2 : 1);
  const alerts = events("client_resume_attention");
  expect(alerts).toHaveLength(unconfirmed ? 1 : 0);
  if (unconfirmed) {
    expect(alerts[0]?.payload).toMatchObject({
      reason: expect.stringContaining("续跑提示送达不明"),
    });
    expect(
      f.store
        .listNotifications({ project_id: f.project, assignment_id: f.ops.id })
        .filter((n) => n.event_id === alerts[0]?.id),
    ).toHaveLength(1);
  }
});

// C-926: SEN-C-549 A-1707 (R-14312, cardigan-ci) as the terminal showed it.
// Claude Code puts its resend placeholder into the empty editor.
const a1707 = [
  "● 我先读一下卡片。",
  "● API Error: Connection lost mid-response. The response above may be incomplete.",
  "─".repeat(20),
  "❯ Resend your message to try again",
  "─".repeat(20),
  "  sen | A-1707 | R-14312",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

test.each(
  ["local", "mac-mini", "cardigan-ci"].flatMap((machine) =>
    ["transcript", "screen"].map((proof) => ({ machine, proof })),
  ),
)(
  "C-926: $machine worker, $proof proof: the A-1707 screen gets one resume within a minute",
  async ({ machine, proof }) => {
    const f = setup(machine),
      a = f.target.assignment;
    const r = f.session(a, false);
    const ref = f.refFor(a);
    f.store.uow.run((tx) => {
      tx.runs.put(f.project, {
        ...tx.runs.get(f.project, r.id)!,
        harness: "claude-code",
        ...(proof === "screen"
          ? {
              bell_delivery: {
                run_id: r.id,
                runtime_ref: ref,
                session_ref: "fixture-session",
                sent_at: f.clock.now(),
                received_at: f.clock.now(),
              },
            }
          : {}),
      });
      tx.assignments.put(f.project, {
        ...tx.assignments.get(f.project, a.id)!,
        session_ref: "fixture-session",
      });
    });
    f.advance(45_000);
    // The transcript records the dropped connection as an unclassified API
    // error; a worker without a transcript leaves only the screen.
    const sample: HarnessActivity | undefined =
      proof === "transcript"
        ? {
            ...stalledTranscript(f.state(), a.id)!,
            error: "unclassified",
            updated_at: f.clock.now(),
          }
        : undefined;
    if (proof === "screen") f.advance(16_000);
    // The real bound-prompt check over an hc fixture: a macOS worker's
    // launcher is the foreground (C-849), Linux workers run the packaged CLI.
    const raw = {
      exec: async (args: string[]) =>
        args[0] === "read"
          ? a1707
          : JSON.stringify({
              address: ref.terminal_ref,
              state: "live",
              status: { state: "unknown" },
              labels: { project: f.project, assignment: a.id },
              created_ms: 10,
              ...(machine === "mac-mini"
                ? {
                    pid: 10,
                    keep: false,
                    foreground: { name: "Python", pid: 10 },
                  }
                : machine === "local"
                  ? { foreground: { name: "claude", pid: 10 } }
                  : {
                      foreground: {
                        name: "node",
                        argv: [
                          "node",
                          "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js",
                        ],
                        pid: 10,
                      },
                    }),
            }),
    };
    const bound = (binding: PromptObservation) =>
      boundPrompt(raw, ref, binding, machine === "mac-mini");
    const typed: string[] = [];
    const runtime = {
      ...f.runtime,
      observe_prompt: vi.fn<NonNullable<Runtime["observe_prompt"]>>(
        async (_ref, binding) => ({
          ok: true,
          value: !!(await bound(binding)),
        }),
      ),
      wake: vi.fn<Runtime["wake"]>(async (_ref, message, options) => {
        if (
          (options?.prompt_binding && !(await bound(options.prompt_binding))) ||
          (options?.before_send && !options.before_send())
        )
          return { ok: true, value: { sent: false, withdrawn: true } };
        typed.push(message);
        return { ok: true, value: { sent: true } };
      }),
    };
    await new ClientRecovery(
      { ...f.options, runtime, harnessActivity: () => sample },
      f.clock,
      () => false,
    ).tick(f.state());
    expect(typed).toEqual([`请继续当前 ${r.id} 未完成的工作。`]);
    expect(
      f.state().events.filter((e) => e.type === "client_resume_sent"),
    ).toHaveLength(1);
  },
);

test("C-1030: each disconnect after verified progress gets a resume, up to the limit; then one host ops handoff", async () => {
  const { f, a, original, service, runtime, events, setSample } =
    disconnected("claude-code");
  await service().tick(f.state());
  const progress = async () => {
    f.advance(60_000);
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, {
        ...tx.assignments.get(f.project, a.id)!,
        last_mcp_activity_at: f.clock.now(),
      }),
    );
    await service().tick(f.state());
  };
  const disconnect = async () => {
    f.advance(60_000);
    setSample({ ...original, updated_at: f.clock.now() });
    await service().tick(f.state());
  };
  for (const n of [2, 3]) {
    await progress();
    await disconnect();
    expect(runtime.wake).toHaveBeenCalledTimes(n);
    expect(events("client_resume_claimed").at(-1)?.payload).toMatchObject({
      reason: `客户端断流，领取本轮第 ${n} 次续跑提示（上限 3 次）`,
    });
  }
  expect(events("client_resume_progressed")).toHaveLength(2);
  expect(events("client_resume_attention")).toEqual([]);
  // The fourth disconnect, after progress again, is past the limit.
  await progress();
  await disconnect();
  await disconnect();
  expect(runtime.wake).toHaveBeenCalledTimes(3);
  expect(events("client_resume_sent")).toHaveLength(3);
  const alerts = events("client_resume_attention");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.payload).toMatchObject({
    reason: expect.stringContaining("已自动续跑 3 次（上限 3 次）"),
  });
  expect(
    f.store
      .listNotifications({ project_id: f.project, assignment_id: f.ops.id })
      .filter((n) => n.event_id === alerts[0]?.id),
  ).toHaveLength(1);
  // Host ops has it; nothing more is sent.
  await progress();
  await disconnect();
  expect(runtime.wake).toHaveBeenCalledTimes(3);
});

test("C-1030: a disconnect without progress since the last resume is no next resume, and the limit is configurable", async () => {
  const { f, original, runtime, events } = disconnected("claude-code");
  const limited = () =>
    new ClientRecovery(
      {
        ...f.options,
        runtime,
        harnessActivity: () => sample,
        upstreamOutage: {
          launch: () =>
            ({
              upstream_outage: {
                client_resume_limit: 1,
                client_progress_wait_ms: 120_000,
              },
            }) as LaunchConfig,
        },
      },
      f.clock,
      () => false,
    );
  let sample: HarnessActivity | undefined = original;
  await limited().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledOnce();
  // Still disconnected, no output: the configured wait, then host ops.
  f.advance(60_000);
  sample = { ...original, updated_at: f.clock.now() };
  await limited().tick(f.state());
  expect(runtime.wake).toHaveBeenCalledOnce();
  expect(events("client_resume_attention")).toEqual([]);
  f.advance(60_000);
  await limited().tick(f.state());
  expect(events("client_resume_attention")[0]?.payload).toMatchObject({
    reason: expect.stringContaining("2 分钟内仍无本轮新进展"),
  });
  expect(runtime.wake).toHaveBeenCalledOnce();
  // With a limit of one, a progressed session's next disconnect goes to host ops.
  const second = disconnected("claude-code");
  sample = second.original;
  const once = () =>
    new ClientRecovery(
      {
        ...second.f.options,
        runtime: second.runtime,
        harnessActivity: () => sample,
        upstreamOutage: {
          launch: () =>
            ({ upstream_outage: { client_resume_limit: 1 } }) as LaunchConfig,
        },
      },
      second.f.clock,
      () => false,
    );
  await once().tick(second.f.state());
  second.f.advance(60_000);
  second.f.store.uow.run((tx) =>
    tx.assignments.put(second.f.project, {
      ...tx.assignments.get(second.f.project, second.a.id)!,
      last_mcp_activity_at: second.f.clock.now(),
    }),
  );
  await once().tick(second.f.state());
  second.f.advance(60_000);
  sample = { ...second.original, updated_at: second.f.clock.now() };
  await once().tick(second.f.state());
  expect(second.runtime.wake).toHaveBeenCalledOnce();
  expect(second.events("client_resume_attention")[0]?.payload).toMatchObject({
    reason: expect.stringContaining("已自动续跑 1 次（上限 1 次）"),
  });
});

/**
 * C-1030 regression: C-1029 A-2973, R-15388 on cardigan-ci (Claude Code over
 * the relay), 12-18. 12:38:56 the one resume was claimed and sent; the
 * resumed turn's first output came at 12:39:57, 61 s later, and the session
 * worked until 12:48:17, when it stopped on "API Error: The response stopped
 * arriving" under the resend placeholder. The patrol at 12:39:56 handed the
 * working session to host ops as "no new progress", and the second disconnect
 * was neither recognized nor resumed.
 */
test("C-1030: the R-15388 sequence records the progress and resumes the second disconnect", async () => {
  const f = setup("cardigan-ci"),
    a = f.target.assignment;
  const r = f.session(a, false);
  const ref = f.refFor(a);
  f.store.uow.run((tx) => {
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, r.id)!,
      harness: "claude-code",
    });
    tx.assignments.put(f.project, {
      ...tx.assignments.get(f.project, a.id)!,
      session_ref: "fixture-session",
    });
  });
  const rule = "─".repeat(20);
  const stopped = (error: string) =>
    [
      "● 正在实现。",
      error,
      rule,
      "❯ Resend your message to try again",
      rule,
      `  cardigan | ${a.id} | ${r.id}`,
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
  const working = [
    "● 正在实现。",
    "✻ Thinking… (12s · esc to interrupt)",
    rule,
    "❯",
    rule,
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  let screen = stopped(
    "● API Error: Connection lost mid-response. The response above may be incomplete.",
  );
  const raw = {
    exec: async (args: string[]) =>
      args[0] === "read"
        ? screen
        : JSON.stringify({
            address: ref.terminal_ref,
            state: "live",
            status: { state: "unknown" },
            labels: { project: f.project, assignment: a.id },
            created_ms: 10,
            foreground: {
              name: "node",
              argv: [
                "node",
                "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js",
              ],
              pid: 10,
            },
          }),
  };
  const bound = (binding: PromptObservation) => boundPrompt(raw, ref, binding);
  const typed: string[] = [];
  const runtime = {
    ...f.runtime,
    observe_prompt: vi.fn<NonNullable<Runtime["observe_prompt"]>>(
      async (_ref, binding) => ({ ok: true, value: !!(await bound(binding)) }),
    ),
    wake: vi.fn<Runtime["wake"]>(async (_ref, message, options) => {
      if (
        (options?.prompt_binding && !(await bound(options.prompt_binding))) ||
        (options?.before_send && !options.before_send())
      )
        return { ok: true, value: { sent: false, withdrawn: true } };
      typed.push(message);
      screen = working;
      return { ok: true, value: { sent: true } };
    }),
  };
  const base = stalledTranscript(f.state(), a.id)!;
  let sample: HarnessActivity = base;
  const patrol = () =>
    new ClientRecovery(
      { ...f.options, runtime, harnessActivity: () => sample },
      f.clock,
      () => false,
    ).tick(f.state());
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
  // 12:38:?? the first drop; the transcript records an unclassified API error.
  f.advance(45_000);
  sample = { ...base, error: "unclassified", updated_at: f.clock.now() };
  f.advance(16_000);
  const T0 = f.clock.now(); // 12:38:56
  await patrol();
  expect(typed).toHaveLength(1);
  expect(events("client_resume_sent")).toHaveLength(1);
  // The resume is echoed into the transcript; the model is still thinking.
  sample = { ...base, updated_at: T0 };
  f.advance(60_000); // 12:39:56, one patrol later, before any output.
  await patrol();
  expect(events("client_resume_attention")).toEqual([]);
  // 12:39:57 the first output, then steady work until 12:48.
  for (let m = 1; m <= 9; m++) {
    const output = at(61_000 + (m - 1) * 60_000);
    sample = { ...base, model_output_at: output, updated_at: output };
    f.advance(60_000);
    await patrol();
  }
  expect(events("client_resume_progressed")).toHaveLength(1);
  expect(events("client_resume_progressed")[0]?.payload).toMatchObject({
    progress_at: at(61_000),
  });
  expect(events("client_resume_attention")).toEqual([]);
  expect(typed).toHaveLength(1);
  // 12:48:17 the relay drops the reply with the newer wording.
  const last = at(61_000 + 8 * 60_000);
  sample = {
    ...base,
    error: "unclassified",
    model_output_at: last,
    updated_at: at(9 * 60_000 + 21_000),
  };
  screen = stopped(
    "● API Error: The response stopped arriving. The response above may be incomplete.",
  );
  f.advance(60_000); // 12:48:56
  await patrol();
  expect(runtime.observe_prompt).toHaveBeenLastCalledWith(ref, {
    project_id: f.project,
    assignment_id: a.id,
    harness: "claude-code",
    require_disconnect: true,
  });
  expect(typed).toEqual([
    `请继续当前 ${r.id} 未完成的工作。`,
    `请继续当前 ${r.id} 未完成的工作。`,
  ]);
  expect(events("client_resume_claimed")).toHaveLength(2);
  expect(events("client_resume_sent")).toHaveLength(2);
  expect(events("client_resume_attention")).toEqual([]);
});
