import { expect, test, vi } from "vitest";
import type { HcClient } from "./client.js";
import { HC_RELEASE } from "./hc-version.js";
import { HerdrRuntime } from "./index.js";
import { ref, value } from "./test-support.js";

// C-852: host-only screen read and the single Enter of host_ops_confirm_prompt.
const identity = { project_id: "fixture", assignment_id: "A-1" };
const bound = {
  ...ref,
  launch_generation: { run_id: "R-1" as never, generation: "one" },
};
async function fixture(screen = "Do you want to proceed?\n❯ 1. Yes") {
  let terminal = {
    address: "t1",
    state: "live",
    created_ms: 1,
    labels: {
      project: "fixture",
      assignment: "A-1",
      run: "R-1",
      generation: "one",
    },
  };
  const client: HcClient = {
    available: async () => true,
    async *lines() {},
    exec: vi.fn(async (args) =>
      args[0] === "--version"
        ? `hc ${HC_RELEASE.version}`
        : args[0] === "read"
          ? screen
          : args[0] === "keys"
            ? ""
            : JSON.stringify(terminal),
    ),
  };
  return {
    client,
    runtime: value(await HerdrRuntime.create({ client, session: "isolated" })),
    set: (next: Partial<typeof terminal>) => {
      terminal = { ...terminal, ...next };
    },
    terminal,
    keys: () =>
      vi
        .mocked(client.exec)
        .mock.calls.filter(([args]) =>
          ["keys", "send", "run", "interrupt", "kill"].includes(args[0] ?? ""),
        )
        .map(([args]) => args),
  };
}

test("reads only the current screen of the bound terminal", async () => {
  const f = await fixture();
  expect(await f.runtime.agentScreen(bound, identity)).toEqual({
    ok: true,
    value: "Do you want to proceed?\n❯ 1. Yes",
  });
  expect(f.client.exec).toHaveBeenCalledWith(["read", "t1", "--lines", "0"]);
  expect(f.keys()).toEqual([]);
});

test("another project, Assignment, generation or a finished terminal is not read", async () => {
  for (const change of [
    {
      labels: {
        project: "x",
        assignment: "A-1",
        run: "R-1",
        generation: "one",
      },
    },
    {
      labels: {
        project: "fixture",
        assignment: "A-2",
        run: "R-1",
        generation: "one",
      },
    },
    {
      labels: {
        project: "fixture",
        assignment: "A-1",
        run: "R-1",
        generation: "two",
      },
    },
    { state: "finished" },
  ]) {
    const f = await fixture();
    f.set(change);
    expect((await f.runtime.agentScreen(bound, identity)).ok).toBe(false);
    expect(
      vi.mocked(f.client.exec).mock.calls.some(([a]) => a[0] === "read"),
    ).toBe(false);
  }
});

test("Enter is pressed only while the screen is accepted, and nothing else", async () => {
  const f = await fixture();
  const accept = vi.fn((s: string) => s.includes("1. Yes"));
  expect(await f.runtime.pressAgentEnter(bound, identity, accept)).toEqual({
    ok: true,
    value: { pressed: true },
  });
  expect(accept).toHaveBeenCalledWith("Do you want to proceed?\n❯ 1. Yes");
  expect(f.keys()).toEqual([["keys", "t1", "enter"]]);

  const g = await fixture("❯ \n? for shortcuts");
  expect(
    await g.runtime.pressAgentEnter(bound, identity, (s) =>
      s.includes("1. Yes"),
    ),
  ).toEqual({ ok: true, value: { pressed: false } });
  expect(g.keys()).toEqual([]);

  const h = await fixture();
  h.set({ state: "finished" });
  expect(
    (await h.runtime.pressAgentEnter(bound, identity, () => true)).ok,
  ).toBe(false);
  expect(h.keys()).toEqual([]);
});
