import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { parseUntil, runModeCommand } from "./run-mode.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "cli-run-mode-"));
  chmodSync(dataDir, 0o700);
  dirs.push(dataDir);
  Store.open({ dataDir }).close();
  const out: string[] = [];
  const io = (env: Record<string, string> = {}): CliIo => ({
    env: { CARDIGAN_DATA_DIR: dataDir, ...env },
    cwd: "/tmp",
    platform: "linux",
    stdout: (text) => {
      out.push(text);
    },
    stderr: vi.fn(),
    signals: { on: vi.fn(), off: vi.fn() },
    spawnInherit: vi.fn(),
    captureCommand: vi.fn(),
  });
  const events = () => {
    const store = Store.open({ dataDir });
    try {
      return store.uow
        .read((tx) => tx.global_events.listAfter(0))
        .filter((e) => e.type === "run_mode_changed");
    } finally {
      store.close();
    }
  };
  return { out, io, events, last: () => JSON.parse(out.at(-1) as string) };
}

test("C-896: mode get/set switches the global mode and audits every switch", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-07T00:00:00.000Z") });
  const s = setup();
  expect(await runModeCommand(["get"], s.io())).toBe(0);
  expect(s.last()).toEqual({
    mode: "normal",
    until: null,
    patrol_interval_minutes: null,
    updated_at: null,
    updated_by: null,
  });

  expect(await runModeCommand(["set", "slow"], s.io())).toBe(0);
  expect(s.last()).toMatchObject({
    mode: "slow",
    patrol_interval_minutes: 180,
  });
  expect(await runModeCommand(["set", "rest", "--until", "8h"], s.io())).toBe(
    0,
  );
  expect(s.last()).toMatchObject({
    mode: "rest",
    until: "2026-12-07T08:00:00.000Z",
    patrol_interval_minutes: null,
  });
  expect(
    await runModeCommand(
      [
        "set",
        "slow",
        "--patrol-interval=45",
        "--until",
        "2026-12-08T09:00+08:00",
      ],
      s.io(),
    ),
  ).toBe(0);
  expect(await runModeCommand(["get"], s.io())).toBe(0);
  expect(s.last()).toMatchObject({
    mode: "slow",
    until: "2026-12-08T01:00:00.000Z",
    patrol_interval_minutes: 45,
    updated_by: "M-1",
  });
  expect(s.events().map((e) => [e.actor.kind, e.payload])).toEqual([
    [
      "human",
      {
        member_id: "M-1",
        from: "normal",
        to: "slow",
        until: null,
        patrol_interval_minutes: 180,
        reason: "manual",
      },
    ],
    [
      "human",
      {
        member_id: "M-1",
        from: "slow",
        to: "rest",
        until: "2026-12-07T08:00:00.000Z",
        patrol_interval_minutes: null,
        reason: "manual",
      },
    ],
    [
      "human",
      {
        member_id: "M-1",
        from: "rest",
        to: "slow",
        until: "2026-12-08T01:00:00.000Z",
        patrol_interval_minutes: 45,
        reason: "manual",
      },
    ],
  ]);
});

test("C-896: out-of-range or malformed input is refused and writes nothing", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-07T00:00:00.000Z") });
  const s = setup();
  for (const args of [
    ["set", "slow", "--patrol-interval", "29"],
    ["set", "slow", "--patrol-interval", "1441"],
    ["set", "slow", "--patrol-interval", "1.5"],
    ["set", "rest", "--patrol-interval", "60"],
    ["set", "normal", "--until", "1h"],
    ["set", "rest", "--until", "2026-12-06T00:00:00Z"],
    ["set", "rest", "--until", "2026-12-08T09:00"],
    ["set", "rest", "--until", "soon"],
    ["set", "sleep"],
    ["set"],
    ["get", "--until", "1h"],
  ])
    await expect(runModeCommand(args, s.io())).rejects.toThrow();
  expect(s.events()).toEqual([]);
});

test("C-896: switching and reading are human only", async () => {
  const s = setup();
  await expect(
    runModeCommand(["set", "rest"], s.io({ CARDIGAN_TOKEN: "x" })),
  ).rejects.toThrow("仅限人类");
  await expect(
    runModeCommand(["get"], s.io({ CARDIGAN_TOKEN: "x" })),
  ).rejects.toThrow("仅限人类");
  // The top-level permission map refuses Token callers before any write.
  expect(
    await main(["mode", "set", "rest"], s.io({ CARDIGAN_TOKEN: "x" })),
  ).toBe(2);
  expect(s.events()).toEqual([]);
});

test("C-896: --until accepts relative durations and zoned ISO times only", () => {
  const now = "2026-12-07T00:00:00.000Z";
  expect(parseUntil("90m", now)).toBe("2026-12-07T01:30:00.000Z");
  expect(parseUntil("2d", now)).toBe("2026-12-09T00:00:00.000Z");
  expect(parseUntil("2026-12-07T10:00:00.5+08:00", now)).toBe(
    "2026-12-07T02:00:00.500Z",
  );
  for (const bad of ["2026-12-07", "2026-12-07T10:00", "1w", "-1h", ""])
    expect(() => parseUntil(bad, now)).toThrow("--until");
});
