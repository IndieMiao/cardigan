import { spawn } from "node:child_process";
import { expect, test, vi } from "vitest";
import {
  HcCore,
  isHerdrCoreProcess,
  runCleanupSteps,
} from "../test-support/hc.js";

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exited = (child: ReturnType<typeof spawn>): Promise<void> =>
  new Promise((resolve) => child.once("exit", () => resolve()));

test("cleanup runs every step and reports all failures with the session and socket", async () => {
  const ran: string[] = [];
  await expect(
    runCleanupSteps({
      session: "fixture-session",
      socket: "/tmp/fixture.sock",
      steps: [
        {
          label: "stop herdr-core",
          run: () => {
            ran.push("stop");
            throw new Error("core still alive");
          },
        },
        {
          label: "close server",
          run: () => {
            ran.push("server");
            throw new Error("server busy");
          },
        },
        {
          label: "remove temporary directory",
          run: () => {
            ran.push("remove");
          },
        },
      ],
    }),
  ).rejects.toThrow(
    /Cleanup failed for herdr session fixture-session \(socket \/tmp\/fixture\.sock\):\n- stop herdr-core: core still alive\n- close server: server busy/,
  );
  expect(ran).toEqual(["stop", "server", "remove"]);
});

test("a recycled or non-herdr PID is never signalled", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: { ...process.env, HC_SESSION: "fixture-session" },
  });
  if (child.pid === undefined) throw new Error("child did not start");
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    expect(isHerdrCoreProcess(child.pid, "fixture-session")).toBe(false);
    const core = new HcCore("fixture-session", "/tmp/no-such-core.sock", {});
    core.trackPid(child.pid);
    core.killRecordedNow();
    expect(running(child.pid)).toBe(true);
    await core.stop();
    expect(running(child.pid)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    await exited(child);
  }
});

test("an already exited PID is skipped without throwing", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  if (child.pid === undefined) throw new Error("child did not start");
  await exited(child);
  const core = new HcCore("fixture-session", "/tmp/no-such-core.sock", {});
  core.trackPid(child.pid, true);
  expect(() => core.killRecordedNow()).not.toThrow();
  await expect(core.stop()).resolves.toBeUndefined();
  expect(isHerdrCoreProcess(child.pid, "fixture-session")).toBe(false);
});

test("a cleanup handle refuses hc calls after the final stop", async () => {
  // A nonexistent socket path keeps this test off every real hc core: any `hc`
  // call for an unknown session would start one, which is the bug this guard
  // prevents.
  const core = new HcCore("fixture-session", "/tmp/no-such-core.sock", {});
  const client = core.client({ timeoutMs: 1000 });
  // Before cleanup the wrapper is the real client: no socket means unavailable.
  await expect(client.available()).resolves.toBe(false);
  // A mid-test stop may come back: e2e recovery tests kill the core on purpose
  // and expect the next hc call to start a new one, so only the final stop latches.
  await core.stop();
  await expect(client.available()).resolves.toBe(false);
  expect(core.lateCalls).toHaveLength(0);
  await core.finalStop();
  // C-1024: the guard reports each late call on stderr with its stack. Keep
  // this deliberate report out of the check log: its "Error: hc get t1 --json"
  // stack line was the first error-looking line there, so the check summary
  // showed it beside whichever unrelated case had failed.
  const reported: string[] = [];
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      reported.push(String(chunk));
      return true;
    });
  try {
    await expect(client.exec(["get", "t1", "--json"])).rejects.toThrow(
      /hc refused: the fixture-session session is stopped \(get t1 --json\)/,
    );
    await expect(client.available()).rejects.toThrow(/session is stopped/);
    // Streams are refused before a child process can be started.
    expect(() => client.lines(["events", "--json"])).toThrow(
      /session is stopped \(events --json \(stream\)\)/,
    );
  } finally {
    stderr.mockRestore();
  }
  expect(reported).toHaveLength(3);
  expect(reported[0]).toContain("[hc-cleanup] hc ran after cleanup:");
  expect(reported[0]).toContain("hc get t1 --json (session fixture-session)");
  // The stack is kept so the late caller can be found from the failure alone.
  expect(core.lateCalls).toHaveLength(3);
  expect(core.lateCalls[0]).toContain("hc get t1 --json");
  expect(core.lateCalls[0]).toContain("hc-cleanup.test.ts");
  expect(() => core.assertStopped()).toThrow(
    /hc ran after herdr-core fixture-session stopped/,
  );
});
