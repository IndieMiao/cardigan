import type { PromptObservation, RunId, RuntimeRef } from "@cardigan/domain";
import { expect, test, vi } from "vitest";
import { boundModelRefusal, boundPrompt } from "./bound-prompt.js";
import type { HcClient } from "./client.js";
import { HC_RELEASE } from "./hc-version.js";
import { HerdrRuntime } from "./index.js";
import { ref, value } from "./test-support.js";

test.each([
  "labelled",
  "project",
  "assignment",
  "generation",
  "run",
  "created",
  "pid",
  "legacy",
  "legacy_alias",
  "legacy_target_missing",
  "legacy_generated",
  "legacy_partial",
  "legacy_empty_labels",
  "legacy_run_label",
  "target_project",
])(
  "bound prompt identity: %s checked at observation and write",
  async (mode) => {
    const legacy = mode.startsWith("legacy");
    const target = {
      project_id: "fixture",
      machine_id: "local",
      session: "fixture",
      generation: "one",
      fingerprint: "fixture-binding",
    };
    const generation = {
      run_id: "R-1" as RunId,
      generation: "a".repeat(32),
    };
    const bound: RuntimeRef = {
      ...ref,
      agent_name:
        legacy && mode !== "legacy_alias"
          ? `coder-${"a".repeat(24)}`
          : ref.agent_name,
      ...(mode === "legacy_target_missing" ? {} : { target }),
      ...((!legacy && mode !== "target_project") || mode === "legacy_generated"
        ? { launch_generation: generation }
        : {}),
    };
    const binding = {
      project_id: mode === "target_project" ? "another" : "fixture",
      assignment_id: "A-1",
      harness: "codex" as const,
    };
    const labelled = {
      project: binding.project_id,
      assignment: binding.assignment_id,
    };
    const generationLabels = {
      run: generation.run_id,
      generation: generation.generation,
    };
    const sent = vi.fn();
    let reads = 0;
    const client: HcClient = {
      available: async () => true,
      async *lines() {},
      exec: async (args) => {
        if (args[0] === "--version") return `hc ${HC_RELEASE.version}`;
        if (args[0] === "read") return "›\n? for shortcuts";
        if (args[0] === "send") {
          sent();
          return "{}";
        }
        const named = args[1] === bound.agent_name;
        const second = named && ++reads % 2 === 0;
        // The direct address check succeeds. A conflicting name lookup inside
        // the slot must still veto the write, independently of that check.
        return JSON.stringify({
          address: bound.terminal_ref,
          state: "live",
          status: { state: "idle" },
          labels: {
            ...(!legacy || !named ? labelled : {}),
            ...(bound.launch_generation ? generationLabels : {}),
            ...(named && mode === "project" ? { project: "other" } : {}),
            ...(named && mode === "assignment" ? { assignment: "A-2" } : {}),
            ...(named && mode === "generation" ? { generation: "other" } : {}),
            ...(named && mode === "run" ? { run: "R-2" } : {}),
            ...(named && mode === "legacy_empty_labels"
              ? { project: "", assignment: "" }
              : {}),
            ...(named && mode === "legacy_run_label" ? { run: "R-9" } : {}),
            ...(named && mode === "legacy_partial"
              ? { project: "fixture" }
              : {}),
          },
          created_ms: mode === "created" && second ? 20 : 10,
          foreground: { name: "codex", pid: mode === "pid" && second ? 2 : 1 },
        });
      },
    };
    const runtime = value(
      await HerdrRuntime.create({
        client,
        session: target.session,
        execution: {
          mode: "local",
          dataDir: "/fixture",
          ...(bound.target ? { target } : {}),
        },
      }),
    );
    const allowed = mode === "labelled" || mode === "legacy";
    expect(value(await runtime.observe_prompt(bound, binding))).toBe(allowed);
    expect(
      value(await runtime.wake(bound, "original", { prompt_binding: binding })),
    ).toEqual(allowed ? { sent: true } : { sent: false, withdrawn: true });
    expect(sent).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

test.each([
  ["status line under an empty editor", "status", true],
  ["plain empty editor", "plain", true],
  ["running turn under the status line", "busy", false],
  ["draft under the status line", "draft", false],
  ["status line without a framed editor", "unframed", false],
  ["more status lines than allowed", "tall", false],
] as const)(
  "C-746 bound prompt (Claude Code): %s",
  async (_label, mode, idle) => {
    const rule = "─".repeat(20);
    const status = ["  fixture | A-1 | coder", "  model | 32% | 4m"];
    const footer = "  ⏵⏵ bypass permissions on (shift+tab to cycle)";
    const screen = {
      status: [rule, "❯ ", rule, ...status, footer],
      plain: [rule, "❯ ", rule, "  ? for shortcuts"],
      busy: [rule, "❯ ", rule, ...status, `${footer} · esc to interrupt`],
      draft: [rule, "❯ draft", rule, ...status, footer],
      unframed: ["text", "❯ ", rule, ...status, footer],
      tall: [rule, "❯ ", rule, ...status, ...status, "  more", footer],
    }[mode].join("\n");
    const client: HcClient = {
      available: async () => true,
      async *lines() {},
      exec: async (args) => {
        if (args[0] === "--version") return `hc ${HC_RELEASE.version}`;
        if (args[0] === "read") return screen;
        return JSON.stringify({
          address: ref.terminal_ref,
          state: "live",
          status: null,
          labels: { project: "fixture", assignment: "A-1" },
          created_ms: 10,
          foreground: { name: "claude", pid: 1 },
        });
      },
    };
    const runtime = value(
      await HerdrRuntime.create({
        client,
        session: "fixture",
        execution: { mode: "local", dataDir: "/fixture" },
      }),
    );
    expect(
      value(
        await runtime.observe_prompt(ref, {
          project_id: "fixture",
          assignment_id: "A-1",
          harness: "claude-code",
        }),
      ),
    ).toBe(idle);
  },
);

test("C-849: outside a macOS worker the terminal's own program never stands for the CLI", async () => {
  const client: HcClient = {
    available: async () => true,
    async *lines() {},
    exec: async (args) => {
      if (args[0] === "--version") return `hc ${HC_RELEASE.version}`;
      if (args[0] === "read") return "─────\n❯ \n─────\n  ? for shortcuts";
      return JSON.stringify({
        address: ref.terminal_ref,
        state: "live",
        status: null,
        labels: { project: "fixture", assignment: "A-1" },
        created_ms: 10,
        pid: 7,
        keep: false,
        foreground: { name: "python3", pid: 7 },
      });
    },
  };
  const runtime = value(
    await HerdrRuntime.create({
      client,
      session: "fixture",
      execution: { mode: "local", dataDir: "/fixture" },
    }),
  );
  expect(
    value(
      await runtime.observe_prompt(ref, {
        project_id: "fixture",
        assignment_id: "A-1",
        harness: "claude-code",
      }),
    ),
  ).toBe(false);
});

// C-926: SEN-C-549 A-1707 (R-14312, cardigan-ci). Claude Code stopped on a
// dropped connection with its stock placeholder in the empty editor.
const rule = "─".repeat(20);
const a1707 = [
  "● 我先读一下卡片。",
  "● API Error: Connection lost mid-response. The response above may be incomplete.",
  rule,
  "❯ Resend your message to try again",
  rule,
  "  sen | A-1707 | R-14312",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");
const launched = { run_id: "R-1" as RunId, generation: "a".repeat(32) };
const workers = {
  local: { ref, launcher: false, terminal: { foreground: { name: "claude" } } },
  // C-849: the macOS launcher, not the CLI, is the terminal's foreground.
  "mac-mini": {
    ref: {
      machine_id: "mac-mini",
      runtime_machine: "mac-mini",
      terminal_ref: "mac-mini/t1",
      agent_name: ref.agent_name,
      launch_generation: launched,
    },
    launcher: true,
    terminal: { pid: 10, keep: false, foreground: { name: "Python" } },
  },
  "cardigan-ci": {
    ref: {
      machine_id: "cardigan-ci",
      runtime_machine: "cardigan-ci",
      terminal_ref: "cardigan-ci/t1",
      agent_name: ref.agent_name,
      launch_generation: launched,
    },
    launcher: false,
    terminal: {
      foreground: {
        name: "node",
        argv: [
          "node",
          "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js",
        ],
      },
    },
  },
} satisfies Record<
  string,
  { ref: RuntimeRef; launcher: boolean; terminal: object }
>;

function worker(name: keyof typeof workers) {
  const w = workers[name];
  const hc = { screen: a1707, state: "unknown" };
  const raw = {
    exec: async (args: string[]) =>
      args[0] === "read"
        ? hc.screen
        : JSON.stringify({
            address: w.ref.terminal_ref,
            state: "live",
            status: { state: hc.state },
            labels: {
              project: "fixture",
              assignment: "A-1",
              ...("launch_generation" in w.ref
                ? { run: launched.run_id, generation: launched.generation }
                : {}),
            },
            created_ms: 10,
            ...w.terminal,
            foreground: { ...w.terminal.foreground, pid: 10 },
          }),
  };
  const observe = (binding: Partial<PromptObservation> = {}) =>
    boundPrompt(
      raw,
      w.ref,
      {
        project_id: "fixture",
        assignment_id: "A-1",
        harness: "claude-code",
        ...binding,
      },
      w.launcher,
    );
  const refusal = () =>
    boundModelRefusal(
      raw,
      w.ref,
      { project_id: "fixture", assignment_id: "A-1", harness: "claude-code" },
      w.launcher,
    );
  return { hc, observe, refusal };
}

test.each(Object.keys(workers) as (keyof typeof workers)[])(
  "C-926: the A-1707 dropped connection under the resend placeholder is a disconnect at the empty editor (%s)",
  async (name) => {
    const { hc, observe, refusal } = worker(name);
    for (const state of ["unknown", "idle", "error"]) {
      hc.state = state;
      // C-842 outage flow and C-842 client recovery (screen proof).
      expect(await observe({ require_upstream_error: "disconnect" })).toBe(
        state,
      );
      expect(await observe({ require_disconnect: true })).toBe(state);
      // Not an outage, not a clear screen, not a refusal.
      expect(await observe({ require_upstream_error: true })).toBe(false);
      expect(await observe({ require_disconnect: false })).toBe(false);
      expect(await refusal()).toBeUndefined();
      // Client recovery with transcript proof: a plain empty editor, which
      // hc's error state never satisfies.
      expect(await observe()).toBe(state === "error" ? false : state);
    }
  },
);

test.each(Object.keys(workers) as (keyof typeof workers)[])(
  "C-926: the resend placeholder counts as empty only directly under a model API error (%s)",
  async (name) => {
    const { hc, observe, refusal } = worker(name);
    const disconnect = { require_upstream_error: "disconnect" } as const;
    const error =
      "● API Error: Connection lost mid-response. The response above may be incomplete.";
    // The same words without the error above are a draft.
    hc.screen = a1707.replace(error, "● 已完成。");
    expect(await observe()).toBe(false);
    hc.screen = a1707.replace(error, `${error}\n● 继续处理。`);
    expect(await observe(disconnect)).toBe(false);
    expect(await observe()).toBe(false);
    // Any other text in the editor is a draft.
    for (const draft of [
      "❯ Resend your message to try again now",
      "❯ Resend your message",
      "❯ 继续",
    ]) {
      hc.screen = a1707.replace("❯ Resend your message to try again", draft);
      expect(await observe(disconnect)).toBe(false);
      expect(await observe()).toBe(false);
    }
    // A running turn is not a stop.
    hc.screen = `${a1707} · esc to interrupt`;
    expect(await observe(disconnect)).toBe(false);
    // C-821: an outage under the same placeholder.
    hc.screen = a1707.replace(error, "⎿  API Error: 503 No available accounts");
    expect(await observe({ require_upstream_error: true })).toBe("unknown");
    expect(await observe(disconnect)).toBe(false);
    // C-924: a refusal under the same placeholder.
    hc.screen = a1707.replace(
      error,
      "⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]",
    );
    expect(await refusal()).toBe("reasoning_extraction");
    expect(await observe(disconnect)).toBe(false);
    expect(await observe({ require_upstream_error: true })).toBe(false);
    // The plain empty editor under the same error is unchanged.
    hc.screen = a1707.replace("❯ Resend your message to try again", "❯");
    expect(await observe(disconnect)).toBe("unknown");
  },
);

// C-1030: C-1029 A-2973 (R-15388, cardigan-ci, 12-18 12:48Z). Newer Claude
// Code words the dropped connection "The response stopped arriving".
const r15388 =
  "● API Error: The response stopped arriving. The response above may be incomplete.";

test.each(Object.keys(workers) as (keyof typeof workers)[])(
  "C-1030: the R-15388 dropped connection under the resend placeholder is a disconnect at the empty editor (%s)",
  async (name) => {
    const { hc, observe, refusal } = worker(name);
    const a1707Error =
      "● API Error: Connection lost mid-response. The response above may be incomplete.";
    hc.screen = a1707.replace(a1707Error, r15388);
    for (const state of ["unknown", "idle", "error"]) {
      hc.state = state;
      expect(await observe({ require_upstream_error: "disconnect" })).toBe(
        state,
      );
      expect(await observe({ require_disconnect: true })).toBe(state);
      expect(await observe({ require_upstream_error: true })).toBe(false);
      expect(await observe({ require_disconnect: false })).toBe(false);
      expect(await refusal()).toBeUndefined();
    }
    // C-924: a refusal, used-up credit or an authentication error under the
    // same placeholder is never a disconnect.
    for (const error of [
      "⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]",
      "● API Error: 402 Insufficient credit balance",
      "● API Error: 403 Usage limit reached for this key",
      "● API Error: 401 Invalid bearer token",
    ]) {
      hc.screen = a1707.replace(a1707Error, error);
      hc.state = "unknown";
      expect(await observe({ require_upstream_error: "disconnect" })).toBe(
        false,
      );
      expect(await observe({ require_disconnect: true })).toBe(false);
    }
  },
);

test("C-926: the resume is typed into the A-1707 editor once its placeholder proves the stop", async () => {
  const typed: string[] = [];
  let state = "error";
  const client: HcClient = {
    available: async () => true,
    async *lines() {},
    exec: async (args) => {
      if (args[0] === "--version") return `hc ${HC_RELEASE.version}`;
      if (args[0] === "read") return a1707;
      if (args[0] === "send") {
        typed.push(String(args.at(-1)));
        return "{}";
      }
      return JSON.stringify({
        address: ref.terminal_ref,
        state: "live",
        status: { state },
        labels: { project: "fixture", assignment: "A-1" },
        created_ms: 10,
        foreground: { name: "claude", pid: 1 },
      });
    },
  };
  const runtime = value(
    await HerdrRuntime.create({
      client,
      session: "fixture",
      execution: { mode: "local", dataDir: "/fixture" },
    }),
  );
  const binding = {
    project_id: "fixture",
    assignment_id: "A-1",
    harness: "claude-code" as const,
  };
  for (const prompt_binding of [
    { ...binding, require_upstream_error: "disconnect" as const },
    { ...binding, require_disconnect: true as const },
  ]) {
    expect(value(await runtime.observe_prompt(ref, prompt_binding))).toBe(true);
    expect(
      value(await runtime.wake(ref, "resume", { prompt_binding })),
    ).toEqual({ sent: true });
  }
  expect(typed).toEqual(["resume", "resume"]);
  state = "working";
  expect(
    value(
      await runtime.wake(ref, "resume", {
        prompt_binding: { ...binding, require_disconnect: true },
      }),
    ).withdrawn,
  ).toBe(true);
  expect(typed).toHaveLength(2);
});
