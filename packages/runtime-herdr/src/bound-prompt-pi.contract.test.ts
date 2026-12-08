import type { PromptObservation, RuntimeRef } from "@cardigan/domain";
import { expect, test } from "vitest";
import { boundModelRefusal, boundPrompt } from "./bound-prompt.js";
import type { HcClient } from "./client.js";
import { HC_RELEASE } from "./hc-version.js";
import { HerdrRuntime } from "./index.js";
import { ref, value } from "./test-support.js";

// C-928 (SEN A-1214, pi 1.4 with deepseek-flash, 12-08 17:50Z): pi gave up
// after its own three retries and sat at its empty editor. The screen below
// is `hc read` of pi 1.4.0 reproduced against a refused connection (blank
// rows shortened, working directory replaced): the chat, the error lines,
// the empty editor between two rules, then pi's footer.
const rule = "─".repeat(120);
const errors = [
  " Error: Connection error.",
  "",
  " Error: Connection error.",
  "",
  " Error: Connection error.",
  "",
  " Error: Connection error.",
  "",
  " Error: Retry failed after 3 attempts: Connection error.",
];
const footer = [
  "~/worktrees/sen/A-1214 (main)",
  `1.1%/128k (auto)${" ".repeat(80)}(deepseek) deepseek-flash`,
];
const screen = (
  above: readonly string[] = errors,
  editor: readonly string[] = [""],
  below: readonly string[] = footer,
) =>
  [
    "",
    " ▀▀█  v1.4.0",
    " █▀ █ escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
    "",
    " hello",
    "",
    ...above,
    "",
    "",
    "",
    rule,
    ...editor,
    rule,
    ...below,
  ].join("\n");
const a1214 = screen();

function pi(foreground: object = { name: "pi" }) {
  const hc = { screen: a1214, state: "error" };
  const raw = {
    exec: async (args: string[]) =>
      args[0] === "read"
        ? hc.screen
        : JSON.stringify({
            address: ref.terminal_ref,
            state: "live",
            status: { app: "pi", state: hc.state, msg: "Connection error." },
            labels: { project: "fixture", assignment: "A-1" },
            created_ms: 10,
            foreground: { ...foreground, pid: 10 },
          }),
  };
  const observe = (binding: Partial<PromptObservation> = {}) =>
    boundPrompt(raw, ref, {
      project_id: "fixture",
      assignment_id: "A-1",
      harness: "pi",
      ...binding,
    });
  return { hc, observe, raw };
}
const disconnect = { require_upstream_error: "disconnect" } as const;

test("C-928: the A-1214 screen is a dropped connection at pi's empty editor", async () => {
  const { hc, observe, raw } = pi();
  for (const state of ["error", "idle", "done", "unknown"]) {
    hc.state = state;
    expect(await observe(disconnect)).toBe(state);
    expect(await observe({ require_disconnect: true })).toBe(state);
    expect(await observe({ require_upstream_error: true })).toBe(false);
    expect(await observe({ require_disconnect: false })).toBe(false);
    expect(await observe({ require_model_refusal: true })).toBe(false);
  }
  expect(
    await boundModelRefusal(raw, ref, {
      project_id: "fixture",
      assignment_id: "A-1",
      harness: "pi",
    }),
  ).toBeUndefined();
  // A working pi never qualifies.
  hc.state = "working";
  expect(await observe(disconnect)).toBe(false);
});

test("C-928: pi's packaged entry stands for pi; another CLI does not", async () => {
  for (const entry of [
    "/opt/pi-1.4.0/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  ])
    expect(
      await pi({ name: "node", argv: ["node", entry] }).observe(disconnect),
    ).toBe("error");
  for (const other of [
    { name: "claude" },
    { name: "codex" },
    { name: "node", argv: ["node", "/srv/x/cli.js"] },
  ])
    expect(await pi(other).observe(disconnect)).toBe(false);
  // Neither Claude Code nor Codex reads pi's screen as theirs.
  const { observe } = pi({ name: "claude" });
  expect(await observe({ ...disconnect, harness: "claude-code" })).toBe(false);
  expect(await observe({ ...disconnect, harness: "codex" })).toBe(false);
});

test.each([
  ["a draft in the editor", screen(errors, ["继续"])],
  ["a multi-line draft", screen(errors, ["", "继续"])],
  [
    "a retry in the editor's top border",
    screen(errors, [""]).replace(
      rule,
      "─ ⠋ Retrying (2/3) in 4s... (escape to cancel) ─",
    ),
  ],
  ["later output", screen([...errors, "", " 继续处理。"])],
  ["another error", screen([" Error: 401 Invalid bearer token"])],
  ["no footer", screen(errors, [""], [])],
  ["no working directory line", screen(errors, [""], [footer[1] as string])],
  [
    "Claude Code's dropped connection",
    screen([
      "● API Error: Connection lost mid-response. The response above may be incomplete.",
    ]),
  ],
])(
  "C-928: pi's %s is not a dropped connection at an empty editor",
  async (_name, shown) => {
    const { hc, observe } = pi();
    hc.screen = shown;
    expect(await observe(disconnect)).toBe(false);
    expect(await observe({ require_disconnect: true })).toBe(false);
  },
);

test("C-928: one extension status line under pi's footer and a compacted context are still pi's footer", async () => {
  const { hc, observe } = pi();
  hc.screen = screen(errors, [""], [...footer, "MCP: 2 servers"]);
  expect(await observe(disconnect)).toBe("error");
  hc.screen = screen(errors, [""], [footer[0] as string, "?/128k (auto)"]);
  expect(await observe(disconnect)).toBe("error");
  hc.screen = screen(errors, [""], [...footer, "one", "two"]);
  expect(await observe(disconnect)).toBe(false);
});

test("C-928: the resume is typed into pi's editor only while the A-1214 error is shown", async () => {
  const typed: string[] = [];
  let shown = a1214;
  let state = "error";
  const client: HcClient = {
    available: async () => true,
    async *lines() {},
    exec: async (args) => {
      if (args[0] === "--version") return `hc ${HC_RELEASE.version}`;
      if (args[0] === "read") return shown;
      if (args[0] === "send") {
        typed.push(String(args.at(-1)));
        return "{}";
      }
      return JSON.stringify({
        address: ref.terminal_ref,
        state: "live",
        status: { app: "pi", state },
        labels: { project: "fixture", assignment: "A-1" },
        created_ms: 10,
        foreground: { name: "pi", pid: 1 },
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
  const prompt_binding = {
    project_id: "fixture",
    assignment_id: "A-1",
    harness: "pi" as const,
    require_upstream_error: "disconnect" as const,
  };
  const bound: RuntimeRef = ref;
  expect(value(await runtime.observe_prompt(bound, prompt_binding))).toBe(true);
  expect(
    value(await runtime.wake(bound, "resume", { prompt_binding })),
  ).toEqual({ sent: true });
  expect(typed).toEqual(["resume"]);
  // pi moved on: a reply after the error, or a running turn.
  shown = screen([...errors, "", " 继续处理。"]);
  expect(
    value(await runtime.wake(bound, "resume", { prompt_binding })).withdrawn,
  ).toBe(true);
  shown = a1214;
  state = "working";
  expect(
    value(await runtime.wake(bound, "resume", { prompt_binding })).withdrawn,
  ).toBe(true);
  expect(typed).toEqual(["resume"]);
});
