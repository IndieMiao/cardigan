import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CommandState,
  ExecutionConfig,
  HumanAction,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  assignment,
  card,
  fixture,
  id,
  run,
} from "../../domain/src/commands/test-fixtures.js";
import {
  executeRunDirCommand,
  measureRunDirectories,
  reclaimableRunDirectories,
  reclaimableRunTemporaries,
  reclaimRunDirectories,
} from "./run-dir-retention.js";

const now = Date.parse("2026-11-25T12:00:00Z");
const DAY = 86_400_000;

function released(n: number, days: number, machine = "local") {
  return {
    ...assignment(n),
    work_item_id: id("work_item", n),
    machine_id: machine,
    status: "released" as const,
    released_at: new Date(now - days * DAY).toISOString(),
  };
}

test("C-743: only Assignments released more than K days, idle, unfenced and not kept by PM are reclaimable", () => {
  const base = fixture();
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
    ...base.work_items[0],
    id: id("work_item", n),
    card_id: id("card", n === 9 ? 2 : 1),
    assignment_id: id("assignment", n),
  }));
  const state = {
    ...base,
    cards: [
      card(1),
      {
        ...card(2),
        status: "done" as const,
        keep_run_dirs: {
          reason: "排查",
          set_by: "assignment:A-4",
          set_at: "2026-11-20T00:00:00.000Z",
        },
      },
    ],
    work_items: items,
    assignments: [
      released(1, 4),
      released(2, 3), // Exactly K days: not yet.
      { ...released(3, 10), status: "active" as const },
      released(4, 5),
      released(5, 5),
      released(6, 5),
      released(7, 5, "mac-mini"),
      {
        ...released(8, 5),
        runtime_ref: {
          machine_id: "local",
          runtime_machine: "local",
          terminal_ref: "local/t1",
          agent_name: "fixture",
        },
      },
      released(9, 30),
      released(10, 30),
    ],
    runs: [
      { ...run(1, 1), status: "completed" as const },
      { ...run(4, 4), status: "running" as const },
    ],
    human_actions: [
      {
        id: id("human_action", 1),
        status: "open",
        blocked_work_items: [id("work_item", 5)],
      } as unknown as HumanAction,
      {
        id: id("human_action", 2),
        status: "open",
        blocked_work_items: [],
        host_assignment_id: id("assignment", 6),
      } as unknown as HumanAction,
    ],
    events: [],
  } as unknown as CommandState;
  const found = reclaimableRunDirectories(state, 3, now);
  expect(found.get("local")).toEqual(["A-1", "A-10"]);
  expect(found.get("mac-mini")).toEqual(["A-7"]);
  expect(reclaimableRunDirectories(state, 4, now).get("local")).toEqual([
    "A-10",
  ]);
});

async function tree() {
  // The remover never walks through a symlinked ancestor (macOS /var is one).
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "cg-run-dirs-")));
  const execution = {
    mode: "local",
    dataDir: tmp,
  } as unknown as ExecutionConfig;
  const parent = join(tmp, "runs", "cardigan");
  const outside = join(tmp, "outside.txt");
  await writeFile(outside, "not ours");
  for (const n of [1, 2]) {
    const dir = join(parent, `A-${n}`);
    await mkdir(join(dir, "sessions/abc/cache"), { recursive: true });
    await writeFile(join(dir, "sessions/abc/log.jsonl"), "x".repeat(9000));
    await writeFile(join(dir, "token"), "secret");
    await symlink(outside, join(dir, "link"));
    await symlink(tmp, join(dir, "sessions/up"));
    await chmod(join(dir, "sessions/abc/cache"), 0o500);
  }
  return {
    tmp,
    parent,
    outside,
    execution,
    close: async () => {
      execFileSync("chmod", ["-R", "u+rwx", tmp]);
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

test("C-743: the remover deletes only named run directories, without following links", async () => {
  const t = await tree();
  try {
    const preview = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1", "A-3"],
      { preview: true },
    );
    expect(preview.results).toEqual([
      { name: "A-1", state: "preview", freed_bytes: expect.any(Number) },
    ]);
    expect((await readdir(t.parent)).sort()).toEqual(["A-1", "A-2"]);
    const reply = await reclaimRunDirectories(t.execution, "cardigan", [
      "A-1",
      "A-3",
      "../A-2",
    ]);
    expect(reply.complete).toBe(true);
    expect(reply.results).toEqual([
      { name: "A-1", state: "removed", freed_bytes: expect.any(Number) },
    ]);
    expect(reply.results[0]?.freed_bytes).toBeGreaterThanOrEqual(8192);
    expect(await readdir(t.parent)).toEqual(["A-2"]);
    expect(await readFile(t.outside, "utf8")).toBe("not ours");
    expect(await readdir(join(t.parent, "A-2/sessions/abc"))).toContain(
      "log.jsonl",
    );
  } finally {
    await t.close();
  }
});

test("C-743: an out-of-time round reports incomplete and leaves the rest for the next round", async () => {
  const t = await tree();
  try {
    // Enough entries that a 1 ms budget always runs out inside the first directory.
    await Promise.all(
      Array.from({ length: 3000 }, (_, i) =>
        writeFile(join(t.parent, "A-1", `f${i}`), ""),
      ),
    );
    const reply = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1", "A-2"],
      {
        run: (file, args, input, timeout) =>
          executeRunDirCommand(
            file,
            args,
            // Already past the deadline once the first entry is reached.
            input.replace(/"budget_ms":\d+/u, '"budget_ms":1'),
            timeout,
          ),
        budgetMs: 1,
      },
    );
    expect(reply.complete).toBe(false);
    expect(reply.results).toEqual([
      { name: "A-1", state: "partial", freed_bytes: expect.any(Number) },
    ]);
    expect((await readdir(t.parent)).sort()).toEqual(["A-1", "A-2"]);
  } finally {
    await t.close();
  }
});

test("C-743: on the control host's Agent machine, the host removes what the Agent account could not, then the leaf", async () => {
  const t = await tree();
  try {
    const calls: string[] = [];
    const reply = await reclaimRunDirectories(
      {
        mode: "agent-ssh",
        dataDir: join(t.tmp, "data"),
        agentRoot: t.tmp,
      } as unknown as ExecutionConfig,
      "cardigan",
      ["A-1", "A-2"],
      {
        hostOwnsParent: true,
        agentCommand: async (_execution, argv) => ({
          file: "agent-ssh",
          args: [...argv],
        }),
        run: async (file, args, input, timeout) => {
          calls.push(file);
          // The Agent pass: it emptied what it owned, but the leaves are the host's.
          if (file === "agent-ssh")
            return JSON.stringify({
              results: [
                { name: "A-1", state: "emptied", freed_bytes: 10 },
                { name: "A-2", state: "partial", freed_bytes: 5 },
              ],
              complete: true,
            });
          expect(JSON.parse(input).names).toEqual(["A-1", "A-2"]);
          return executeRunDirCommand(file, args, input, timeout);
        },
      },
    );
    expect(calls).toEqual(["agent-ssh", "/usr/bin/python3"]);
    expect(reply.results.map((r) => [r.name, r.state])).toEqual([
      ["A-1", "removed"],
      ["A-2", "removed"],
    ]);
    expect(reply.results[0]?.freed_bytes).toBeGreaterThan(10);
    expect(await readdir(t.parent)).toEqual([]);
  } finally {
    await t.close();
  }
});

test("C-743: a reply naming a directory the host did not ask for is rejected", async () => {
  await expect(
    reclaimRunDirectories(
      { mode: "local", dataDir: "/nonexistent" } as unknown as ExecutionConfig,
      "cardigan",
      ["A-1"],
      {
        run: async () =>
          JSON.stringify({
            results: [{ name: "A-2", state: "removed", freed_bytes: 1 }],
            complete: true,
          }),
      },
    ),
  ).rejects.toThrow("Invalid run directory reply");
});

test("C-935: a released Assignment's temporary is reclaimable after the grace period, under the same exclusions", () => {
  const minute = 60_000;
  const at = (n: number, minutes: number, machine = "local") => ({
    ...released(n, 0, machine),
    released_at: new Date(now - minutes * minute).toISOString(),
  });
  const base = fixture();
  const state = {
    ...base,
    cards: [card(1)],
    work_items: [1, 2, 3, 4, 5].map((n) => ({
      ...base.work_items[0],
      id: id("work_item", n),
      card_id: id("card", 1),
      assignment_id: id("assignment", n),
    })),
    assignments: [
      at(1, 31),
      at(2, 30), // Exactly the grace period: not yet.
      { ...at(3, 120), status: "active" as const },
      {
        ...at(4, 120),
        runtime_ref: {
          machine_id: "local",
          runtime_machine: "local",
          terminal_ref: "local/t1",
          agent_name: "fixture",
        },
      },
      at(5, 45, "mac-mini"),
    ],
    runs: [],
    human_actions: [],
    events: [],
  } as unknown as CommandState;
  const found = reclaimableRunTemporaries(state, 30 * minute, now);
  expect(found.get("local")).toEqual(["A-1"]);
  expect(found.get("mac-mini")).toEqual(["A-5"]);
  expect(
    reclaimableRunTemporaries(
      { ...state, runs: [{ ...run(1, 1), status: "running" as const }] },
      30 * minute,
      now,
    ).get("local"),
  ).toBeUndefined();
});

async function withTemporary() {
  const t = await tree();
  for (const n of [1, 2]) {
    const dir = join(t.parent, `A-${n}`, "temporary");
    await mkdir(join(dir, "export/obj"), { recursive: true });
    await writeFile(join(dir, "game.apk"), "x".repeat(20_000));
    await writeFile(join(dir, "export/obj/shot.png"), "y".repeat(5000));
    await symlink(t.outside, join(dir, "export/link"));
  }
  return t;
}

test("C-935: only the named run directories' temporary goes; session records, logs and other directories stay", async () => {
  const t = await withTemporary();
  try {
    const preview = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1"],
      { part: "temporary", inUse: true, preview: true },
    );
    expect(preview.results).toEqual([
      { name: "A-1", state: "preview", freed_bytes: expect.any(Number) },
    ]);
    expect(await readdir(join(t.parent, "A-1"))).toContain("temporary");
    const reply = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1", "A-3", "../A-2"],
      { part: "temporary", inUse: true },
    );
    expect(reply).toEqual({
      results: [
        { name: "A-1", state: "removed", freed_bytes: expect.any(Number) },
      ],
      complete: true,
    });
    expect(reply.results[0]?.freed_bytes).toBeGreaterThanOrEqual(24_000);
    expect((await readdir(join(t.parent, "A-1"))).sort()).toEqual([
      "link",
      "sessions",
      "token",
    ]);
    expect(
      await readFile(join(t.parent, "A-1/sessions/abc/log.jsonl"), "utf8"),
    ).toHaveLength(9000);
    expect(await readdir(join(t.parent, "A-2/temporary"))).toContain(
      "game.apk",
    );
    expect(await readFile(t.outside, "utf8")).toBe("not ours");
    // Nothing left to remove: the name is answered so the host stops asking.
    expect(
      (
        await reclaimRunDirectories(t.execution, "cardigan", ["A-1"], {
          part: "temporary",
          inUse: true,
        })
      ).results,
    ).toEqual([{ name: "A-1", state: "absent", freed_bytes: 0 }]);
  } finally {
    await t.close();
  }
});

/**
 * Start a process that uses `cwd` or holds `file` open; resolves once it
 * does. The file's path arrives on stdin, so only the open file names it.
 */
async function holder(options: { cwd?: string; file?: string }) {
  const { spawn } = await import("node:child_process");
  const child = spawn(
    "/usr/bin/python3",
    [
      "-c",
      "import sys,time\np=sys.stdin.readline().strip()\nf=open(p) if p else None\nprint('ready',flush=True)\ntime.sleep(60)",
    ],
    { cwd: options.cwd ?? "/", stdio: ["pipe", "pipe", "ignore"] },
  );
  child.stdin.end(`${options.file ?? ""}\n`);
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
  });
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null)
          return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  };
}

test("C-935: a run directory a process still uses (cwd or an open file) keeps its temporary", async () => {
  const t = await withTemporary();
  const cwd = await holder({ cwd: join(t.parent, "A-1/temporary/export") });
  const open = await holder({
    file: join(t.parent, "A-2/sessions/abc/log.jsonl"),
  });
  try {
    const reply = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1", "A-2"],
      { part: "temporary", inUse: true },
    );
    expect(reply.results).toEqual([
      { name: "A-1", state: "in_use", freed_bytes: 0 },
      { name: "A-2", state: "in_use", freed_bytes: 0 },
    ]);
    expect(await readdir(join(t.parent, "A-1/temporary"))).toContain(
      "game.apk",
    );
    await cwd.stop();
    const next = await reclaimRunDirectories(
      t.execution,
      "cardigan",
      ["A-1", "A-2"],
      { part: "temporary", inUse: true },
    );
    expect(next.results.map((r) => [r.name, r.state])).toEqual([
      ["A-1", "removed"],
      ["A-2", "in_use"],
    ]);
  } finally {
    await cwd.stop();
    await open.stop();
    await t.close();
  }
});

test("C-935: on the control host's Agent machine, the host removes the temporary leaf the Agent account emptied", async () => {
  const t = await withTemporary();
  try {
    const inputs: Record<string, unknown>[] = [];
    const reply = await reclaimRunDirectories(
      {
        mode: "agent-ssh",
        dataDir: join(t.tmp, "data"),
        agentRoot: t.tmp,
      } as unknown as ExecutionConfig,
      "cardigan",
      ["A-1"],
      {
        part: "temporary",
        inUse: true,
        hostOwnsParent: true,
        agentCommand: async (_execution, argv) => ({
          file: "agent-ssh",
          args: [...argv],
        }),
        run: async (file, args, input, timeout) => {
          inputs.push(JSON.parse(input));
          if (file === "agent-ssh")
            return JSON.stringify({
              results: [{ name: "A-1", state: "partial", freed_bytes: 7 }],
              complete: true,
            });
          return executeRunDirCommand(file, args, input, timeout);
        },
      },
    );
    expect(inputs.map((i) => [i.part, i.in_use])).toEqual([
      ["temporary", true],
      ["temporary", true],
    ]);
    expect(reply.results.map((r) => [r.name, r.state])).toEqual([
      ["A-1", "removed"],
    ]);
    expect((await readdir(join(t.parent, "A-1"))).sort()).toEqual([
      "link",
      "sessions",
      "token",
    ]);
  } finally {
    await t.close();
  }
});

test("C-935: the measurement reports each run directory and its temporary, counting a hard link once", async () => {
  const t = await withTemporary();
  try {
    await writeFile(join(t.parent, "stray"), "z".repeat(4096));
    const before = await measureRunDirectories(t.execution, "cardigan");
    // A second name of the same file adds no allocated bytes (block sizes
    // differ between file systems, so compare with the same tree).
    await link(
      join(t.parent, "A-1/temporary/game.apk"),
      join(t.parent, "A-1/temporary/copy.apk"),
    );
    const m = await measureRunDirectories(t.execution, "cardigan");
    expect(m.complete).toBe(true);
    expect(m.usage.map((u) => u.name)).toEqual(["A-1", "A-2"]);
    const [one, two] = m.usage;
    if (!one || !two) throw new Error("usage");
    expect(one.temporary_bytes).toBeGreaterThanOrEqual(24_000);
    expect(one).toEqual(before.usage[0]);
    expect(one.bytes - one.temporary_bytes).toBeGreaterThanOrEqual(9000);
    expect(one.temporary_bytes).toBe(two.temporary_bytes);
    expect(m.total_bytes).toBeGreaterThanOrEqual(one.bytes + two.bytes + 4096);
    await rm(join(t.parent, "A-2/temporary"), {
      recursive: true,
      force: true,
    });
    const after = await measureRunDirectories(t.execution, "cardigan");
    expect(after.usage[1]?.temporary_bytes).toBe(0);
    expect(
      await measureRunDirectories(
        {
          mode: "local",
          dataDir: "/nonexistent",
        } as unknown as ExecutionConfig,
        "cardigan",
      ),
    ).toEqual({ usage: [], total_bytes: 0, complete: true });
  } finally {
    await t.close();
  }
});

test("C-935: a usage reply naming a non-Assignment entry or a temporary larger than its directory is rejected", async () => {
  const execution = {
    mode: "local",
    dataDir: "/nonexistent",
  } as unknown as ExecutionConfig;
  for (const usage of [
    [["../x", 1, 0]],
    [["A-1", 1, 2]],
    [
      ["A-1", 2, 1],
      ["A-1", 2, 1],
    ],
  ])
    await expect(
      measureRunDirectories(execution, "cardigan", {
        run: async () =>
          JSON.stringify({ usage, total_bytes: 3, complete: true }),
      }),
    ).rejects.toThrow("Invalid run directory usage reply");
});

test("C-935: an open human action holds a temporary only when its text points into that run directory", () => {
  const minute = 60_000;
  const base = fixture();
  const at = (n: number) => ({
    ...released(n, 5),
    released_at: new Date(now - 60 * minute).toISOString(),
  });
  const action = (n: number, text: string, requester?: number) =>
    ({
      id: id("human_action", n),
      status: "open",
      requested_by: requester ? `assignment:A-${requester}` : "human",
      instructions: text,
      why_human: "需要真机",
      expected_return: "结果",
      blocked_work_items: [],
      follow_up_work_items: [id("work_item", 1)],
    }) as unknown as HumanAction;
  const state = {
    ...base,
    cards: [card(1)],
    work_items: [1, 2, 3, 4].map((n) => ({
      ...base.work_items[0],
      id: id("work_item", n),
      card_id: id("card", 1),
      assignment_id: id("assignment", n),
    })),
    assignments: [at(1), at(2), at(3), at(4)],
    runs: [],
    human_actions: [
      // Names A-1's work only: holds its whole run directory, not temporary.
      action(1, "装最新附件里的包到真机验证"),
      action(
        2,
        "安装 /Users/w/sensen/runs/sensen-godot/A-2/temporary/game.apk 后验证",
      ),
      action(3, "安装 $TMPDIR/build/game.apk", 3),
    ],
    events: [],
  } as unknown as CommandState;
  expect(
    reclaimableRunTemporaries(state, 30 * minute, now).get("local"),
  ).toEqual(["A-1", "A-4"]);
  expect(reclaimableRunDirectories(state, 0, now + 1).get("local")).toEqual([
    "A-2",
    "A-3",
    "A-4",
  ]);
});
