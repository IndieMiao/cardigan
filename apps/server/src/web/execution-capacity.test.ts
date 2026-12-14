import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireMergeCheckCapacity,
  effectiveRunLimit,
  loadRunCapacityConfig,
} from "@cardigan/host";
import { Store } from "@cardigan/store";
import { expect, test } from "vitest";
import {
  assignment,
  fixture,
  run,
} from "../../../../packages/domain/src/commands/test-fixtures.js";
import { m5Cross, TEST_PASSWORD } from "../../test-support/m5-cross.js";
import {
  buildCapacityView,
  CAPACITY_REFRESH_MS,
  capacitySnapshotOf,
  ExecutionCapacitySnapshots,
  executionCapacity,
  executionCapacityInputs,
  executionCapacityRevision,
} from "./execution-capacity.js";

test("MC-5 exposes configured resource slots per machine, sorted, without unconfigured keys", () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    store.createProject({ id: "first" });
    store.uow.run((tx) => {
      const item = fixture().work_items[0];
      if (!item) throw new Error("Missing fixture");
      tx.work_items.put("first", item);
      const owner = assignment(1);
      tx.assignments.put("first", owner);
      tx.runs.put("first", {
        ...run(1),
        status: "running",
        resource_keys: ["godot", "blender", "unconfigured"],
      });
    });
    const limits = (machine: string) =>
      machine === "local"
        ? new Map([
            ["ios.simulator", 1],
            ["blender", 2],
          ])
        : new Map<string, number>();
    const result = executionCapacity(
      store,
      () => 4,
      undefined,
      () => 24,
      undefined,
      limits,
    );
    expect(
      result.agents.map(({ machine_id, resources }) => ({
        machine_id,
        resources,
      })),
    ).toEqual([
      {
        machine_id: "local",
        resources: [
          { key: "blender", occupied: 1, limit: 2 },
          { key: "ios.simulator", occupied: 0, limit: 1 },
        ],
      },
    ]);
    // Without trusted limits nothing is configured, so nothing is shown.
    expect(executionCapacity(store).agents[0]?.resources).toEqual([]);
  } finally {
    store.close();
  }
});

test("legacy assignments without machine registration fall back to configured name, then ID", () => {
  const store = Store.open({ dbPath: ":memory:" });
  const project = "legacy-capacity";
  const created_at = "2026-01-01T00:00:00.000Z";
  try {
    // Model already-persisted legacy data, not a new project with automatic local registration.
    store.uow.run((tx) => {
      store.database
        .prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)")
        .run(project, "Legacy fixture", created_at);
      tx.assignments.put(project, {
        id: "A-1",
        scope: "standing",
        role_id: "pm",
        role_version: 1,
        status: "active",
        runtime_state: "not_provisioned",
        machine_id: "local",
        runtime_ref: null,
        mcp_token_id: "fixture-token-reference",
        created_at,
      });
    });
    const machine = {
      machine_id: "local",
      running: 0,
      total_running: 0,
      limit: 4,
      max_limit: 24,
      queued: 0,
      merge_check_slots: 0,
    };
    for (const configured of ["Workstation", undefined]) {
      const result = executionCapacity(
        store,
        () => 4,
        undefined,
        () => 24,
        () => configured,
      );
      expect(result.agents).toEqual([
        { ...machine, label: configured ?? "local", resources: [] },
      ]);
      expect(store.uow.read((tx) => tx.machines.list(project))).toEqual([]);
    }
  } finally {
    store.close();
  }
});

test.each([undefined, 8, 24])(
  "HTTP enforces the host ceiling %s and exposes it to the input",
  async (maximum) => {
    const configDir = await mkdtemp(join(tmpdir(), "execution-capacity-"));
    await writeFile(
      join(configDir, "run-capacity.yaml"),
      maximum === undefined
        ? "machines: {}\n"
        : `machines: { local: { limit: 4, max_limit: ${maximum}, display_name: Workstation } }\n`,
      { mode: 0o600 },
    );
    const config = await loadRunCapacityConfig({ configDir });
    const f = await m5Cross({
      runLimit: config.forMachine,
      runLimitMaximum: config.maxForMachine,
      machineDisplayName: config.displayNameForMachine,
    });
    try {
      await f.password(TEST_PASSWORD);
      await f.login();
      const cap = maximum ?? 16;
      const path = f.projectPath("/execution/capacity");
      const save = (limit: number, extra = {}) =>
        f.call(path, {
          method: "POST",
          body: { machine_id: "local", limit, ...extra },
          headers: { "idempotency-key": `cap-${limit}` },
        });
      // New projects have a real local registration, which takes precedence over YAML display_name.
      expect(
        f
          .store()
          .uow.read((tx) => tx.machines.get(f.project.project_id, "local")),
      ).toMatchObject({ id: "local", label: "local" });
      expect((await f.call(path)).json).toMatchObject({
        agents: [
          {
            machine_id: "local",
            label: "local",
            limit: 4,
            max_limit: cap,
          },
        ],
      });
      const rejected = await save(cap + 1);
      expect(rejected.status).toBe(400);
      expect(rejected.json).toMatchObject({
        error: { message: `并发上限不能超过 ${cap}。` },
      });
      expect((await save(cap + 1, { max_limit: cap + 1 })).status).toBe(400);
      expect(
        f
          .store()
          .uow.read((tx) =>
            tx.global_events
              .listAfter(0)
              .filter((e) => e.type === "run_capacity_updated"),
          ),
      ).toHaveLength(0);
      expect((await save(cap)).status).toBe(200);
      expect((await f.call(path)).json).toMatchObject({
        agents: [{ limit: cap }],
      });
      expect(
        effectiveRunLimit(f.store(), "local", config.forMachine, () => 2),
      ).toBe(2);
      expect(
        effectiveRunLimit(
          f.store(),
          "local",
          config.forMachine,
          config.maxForMachine,
        ),
      ).toBe(cap);

      f.store().uow.run((tx) =>
        tx.machines.put(f.project.project_id, {
          id: "local",
          label: "Registered workstation",
          status: "online",
          herdr_machine: "local",
          os: "linux",
          arch: "x64",
          tags: [],
          max_assignments: 4,
          last_seen: "2026-11-12T00:00:00.000Z",
        }),
      );
      expect((await f.call(path)).json).toMatchObject({
        agents: [{ label: "Registered workstation" }],
      });
    } finally {
      await f.close();
      await rm(configDir, { recursive: true, force: true });
    }
  },
);

test("C-145 human session alone edits capacity, with validation, idempotency and global audit", async () => {
  const f = await m5Cross();
  try {
    const path = f.projectPath("/execution/capacity");
    const write = (
      body: unknown,
      key?: string,
      headers: Record<string, string> = {},
      anonymous = false,
    ) =>
      f.call(path, {
        method: "POST",
        body,
        headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) },
        anonymous,
      });
    expect((await f.call(path)).status).toBe(401);
    await f.password(TEST_PASSWORD);
    await f.login();
    const input = { machine_id: "local", limit: 6 };
    expect((await write(input)).status).toBe(400);
    for (const role_id of ["coder", "pm", "host_ops"]) {
      // Credential scope does not matter: even a broadly granted Agent token is not a human session.
      const assignment_id = `A-${100 + ["coder", "pm", "host_ops"].indexOf(role_id)}`;
      const { work_item_id: _item, ...base } = f.primary.owner;
      f.store().uow.run((tx) =>
        tx.assignments.put(f.project.project_id, {
          ...base,
          id: assignment_id as never,
          role_id,
          scope: "standing",
          standing_mode: "ops",
        }),
      );
      const token = f.store().issueToken({
        project_id: f.project.project_id,
        assignment_id: assignment_id as never,
        role: {
          role_version: 1,
          allowed_tools: ["whoami", "assign", "host_ops_cancel_run"],
        },
      });
      expect(
        (
          await write(
            input,
            role_id,
            { authorization: `Bearer ${token.token}` },
            true,
          )
        ).status,
      ).toBe(401);
    }
    expect(
      (await write({ ...input, actor: { kind: "human" } }, "spoof")).status,
    ).toBe(400);
    expect(
      (await write({ ...input, max_concurrent: 6 }, "executor")).status,
    ).toBe(400);
    expect(
      (await write({ machine_id: "remote-check-only", limit: 3 }, "unknown"))
        .status,
    ).toBe(404);
    for (const limit of [0, -1, 1.5, "6", null, Number.MAX_SAFE_INTEGER + 1])
      expect(
        (await write({ machine_id: "local", limit }, `invalid-${limit}`))
          .status,
      ).toBe(400);
    const first = await write(input, "first");
    expect(first.status).toBe(200);
    expect((await write(input, "first")).json).toEqual(first.json);
    expect((await write({ ...input, limit: 7 }, "first")).status).toBe(409);
    expect((await write({ ...input, limit: 2 }, "lower")).status).toBe(200);
    expect((await f.call(path)).json).toMatchObject({
      agents: [{ machine_id: "local", limit: 2 }],
      merge_checks: [],
    });
    f.store().createProject({ id: "other" });
    expect(
      (await f.call("/api/projects/other/execution/capacity")).json,
    ).toMatchObject({ agents: [{ machine_id: "local", limit: 2 }] });
    expect(effectiveRunLimit(f.store(), "local", () => 4)).toBe(2);
    expect(effectiveRunLimit(f.store(), "local", () => 0)).toBe(0);
    expect(
      f
        .store()
        .uow.read((tx) =>
          tx.global_events
            .listAfter(0)
            .filter((event) => event.type === "run_capacity_updated"),
        ),
    ).toMatchObject([
      {
        actor: { kind: "human" },
        created_at: expect.any(String),
        payload: {
          machine_id: "local",
          member_id: "M-1",
          old_value: 4,
          new_value: 6,
        },
      },
      { actor: { kind: "human" }, payload: { old_value: 6, new_value: 2 } },
    ]);
  } finally {
    await f.close();
  }
});

/** A build the test finishes by hand. */
function gate<T>() {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("C-1004 the shared capacity snapshot is rebuilt only when counted inputs move or the interval passes, and never makes SSE wait", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    store.createProject({ id: "first" });
    const item = fixture().work_items[0];
    if (!item) throw new Error("Missing fixture");
    store.uow.run((tx) => {
      tx.work_items.put("first", item);
      tx.assignments.put("first", assignment(1));
    });
    let clock = 0;
    const now = "2030-01-01T00:00:00.000Z";
    const builds: ReturnType<typeof gate<string>>[] = [];
    const errors: unknown[] = [];
    const pushed: (string | undefined)[] = [];
    const view = (project: string | undefined, at: string) =>
      JSON.stringify(
        executionCapacity(
          store,
          () => 4,
          undefined,
          undefined,
          undefined,
          undefined,
          project,
          at,
        ),
      );
    const snapshots = new ExecutionCapacitySnapshots({
      now: () => now,
      monotonicMs: () => clock,
      inputs: (at) => executionCapacityInputs(store, at),
      compute: (project, at) => {
        const build = gate<string>();
        builds.push(build);
        // The body is what the store says when the build is let through.
        return build.promise.then(() => view(project, at));
      },
      onError: (error) => errors.push(error),
      onRevision: (project) => pushed.push(project),
    });
    const finish = async (index: number) => {
      builds[index]?.open("");
      await flush();
    };
    // Before the first build SSE has nothing to send and does not wait.
    expect(snapshots.revision("first")).toBeUndefined();
    expect(builds).toHaveLength(1);
    // The GET waits for that same build instead of starting another.
    const first = snapshots.read("first");
    expect(snapshots.revision("first")).toBeUndefined();
    expect(builds).toHaveLength(1);
    await finish(0);
    const idle = await first;
    expect(idle).toEqual(capacitySnapshotOf(view("first", now)));
    expect(idle.revision).toBe(executionCapacityRevision(store, () => 4));
    expect(JSON.parse(idle.body).agents).toMatchObject([{ running: 0 }]);
    // Open streams are told at once, not on their next poll.
    expect(pushed).toEqual(["first"]);
    // Polls without a write share the built snapshot.
    for (let i = 0; i < 5; i++) {
      expect(await snapshots.read("first")).toBe(idle);
      expect(snapshots.revision("first")).toBe(idle.revision);
    }
    expect(builds).toHaveLength(1);
    // Each project keeps its own snapshot (lease labels name "本项目").
    const second = snapshots.read("second");
    expect(builds).toHaveLength(2);
    await finish(1);
    await second;
    // A Run write moves the counters: SSE keeps the finished revision until
    // the rebuild is done, the GET waits for it, and both share one build.
    store.uow.run((tx) =>
      tx.runs.put("first", { ...run(1), status: "running" }),
    );
    expect(snapshots.revision("first")).toBe(idle.revision);
    expect(builds).toHaveLength(3);
    const reading = snapshots.read("first");
    expect(builds).toHaveLength(3);
    await finish(2);
    const running = await reading;
    expect(running.revision).not.toBe(idle.revision);
    expect(JSON.parse(running.body).agents).toMatchObject([{ running: 1 }]);
    expect(pushed).toEqual(["first", "second", "first"]);
    expect(snapshots.revision("first")).toBe(running.revision);
    expect(await snapshots.read("first")).toBe(running);
    expect(builds).toHaveLength(3);
    // A human run limit lives outside the counted collections.
    store.database
      .prepare(
        "INSERT INTO run_capacity_limits (machine_id, doc) VALUES (?, ?)",
      )
      .run("local", JSON.stringify({ machine_id: "local", limit: 2 }));
    const limiting = snapshots.read("first");
    await finish(3);
    const limited = await limiting;
    expect(JSON.parse(limited.body).agents).toMatchObject([{ limit: 2 }]);
    // Past the interval the GET answers the current snapshot at once and the
    // clock- and process-driven inputs are rebuilt in the background; an
    // unchanged view keeps its revision, so clients do not refetch.
    clock += CAPACITY_REFRESH_MS;
    expect(await snapshots.read("first")).toBe(limited);
    expect(builds).toHaveLength(5);
    expect(await snapshots.read("first")).toBe(limited);
    expect(builds).toHaveLength(5);
    await finish(4);
    expect(snapshots.peek("first")).not.toBe(limited);
    expect(snapshots.revision("first")).toBe(limited.revision);
    // Only a changed revision is pushed.
    expect(pushed).toEqual(["first", "second", "first", "first"]);
    // A failed background rebuild keeps the last snapshot, is reported, and
    // is not retried by every poll before another interval passes.
    clock += CAPACITY_REFRESH_MS;
    expect(snapshots.revision("first")).toBe(limited.revision);
    builds[5]?.fail(new Error("worker gone"));
    await flush();
    expect(errors).toHaveLength(1);
    for (let i = 0; i < 3; i++)
      expect(snapshots.revision("first")).toBe(limited.revision);
    expect(builds).toHaveLength(6);
    clock += CAPACITY_REFRESH_MS;
    snapshots.revision("first");
    expect(builds).toHaveLength(7);
    await finish(6);
  } finally {
    store.close();
  }
});

test("C-1004 a GET whose build fails answers the failure and the next GET builds again", async () => {
  let attempt = 0;
  const snapshots = new ExecutionCapacitySnapshots({
    now: () => "2030-01-01T00:00:00.000Z",
    inputs: () => "same",
    compute: async () => {
      attempt++;
      if (attempt === 1) throw new Error("read_busy");
      return "{}";
    },
  });
  await expect(snapshots.read("first")).rejects.toThrow("read_busy");
  expect(await snapshots.read("first")).toEqual(capacitySnapshotOf("{}"));
  expect(attempt).toBe(2);
});

test("C-634 counted capacity inputs follow active leases at the read time and running checks", () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    store.createProject({ id: "first" });
    const before = executionCapacityInputs(store, "2030-01-01T00:00:00.000Z");
    store.database
      .prepare(
        "INSERT INTO machine_resource_leases (generation, machine, resource, project, starts_at, ends_at, endpoints) VALUES ('g1', 'local', 'godot', 'first', '2030-01-01T00:00:00.000Z', '2030-01-01T01:00:00.000Z', '[]')",
      )
      .run();
    const leased = executionCapacityInputs(store, "2030-01-01T00:00:00.000Z");
    expect(leased).not.toBe(before);
    // Once the reservation has ended the inputs match the empty calendar again.
    expect(executionCapacityInputs(store, "2030-01-01T02:00:00.000Z")).toBe(
      before,
    );
    const release = acquireMergeCheckCapacity(store, "first", "check");
    try {
      expect(
        executionCapacityInputs(store, "2030-01-01T02:00:00.000Z"),
      ).not.toBe(before);
    } finally {
      release();
    }
    expect(executionCapacityInputs(store, "2030-01-01T02:00:00.000Z")).toBe(
      before,
    );
  } finally {
    store.close();
  }
});

test("C-844 an emulator outside any Run's slot shows on its machine as unregistered, by project, without ports or PIDs", () => {
  const store = Store.open({ dbPath: ":memory:" });
  try {
    for (const id of ["first", "second"]) store.createProject({ id });
    const now = "2032-01-01T00:00:00.000Z";
    const before = executionCapacityInputs(store, now);
    const insert = store.database.prepare(
      "INSERT INTO machine_unregistered_emulators (project,machine,pid,started,kind,port,first_seen_at,last_seen_at,stop_failed_at) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    insert.run("first", "local", 4242, "1", "qemu", 5554, now, now, null);
    insert.run("first", "local", 4243, "1", "launcher", 5554, now, now, null);
    expect(executionCapacityInputs(store, now)).not.toBe(before);
    const view = (project: string) =>
      executionCapacity(
        store,
        () => 4,
        undefined,
        () => 24,
        undefined,
        undefined,
        project,
        now,
      ).agents.find((a) => a.machine_id === "local")?.lease_details;
    expect(view("first")).toEqual([
      "android.emulator：未登记的模拟器 1 个（本项目）",
    ]);
    insert.run("first", "local", 4300, "2", "qemu", null, now, now, now);
    expect(view("second")).toEqual([
      "android.emulator：未登记的模拟器 2 个（项目 first，停止失败）",
    ]);
    expect(JSON.stringify(view("second"))).not.toMatch(/4242|5554/u);
  } finally {
    store.close();
  }
});

test("C-1004 the off-thread snapshot matches the inline view: granted holders, lease expiry, host probes and trusted machine configuration", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  const releases: (() => void)[] = [];
  try {
    for (const id of ["first", "second"]) store.createProject({ id });
    const item = fixture().work_items[0];
    if (!item) throw new Error("Missing fixture");
    store.uow.run((tx) => {
      tx.work_items.put("first", item);
      tx.assignments.put("first", {
        ...assignment(1),
        machine_id: "lab",
      } as never);
    });
    const start = "2032-01-01T00:00:00.000Z";
    const end = "2032-01-01T01:00:00.000Z";
    // A calendar reservation held by another project.
    store.database
      .prepare(
        "INSERT INTO machine_resource_leases (generation, machine, resource, project, starts_at, ends_at, endpoints, source) VALUES ('rsv-1', 'lab', 'android.emulator', 'second', ?, ?, '[]', 'human')",
      )
      .run(start, end);
    // Host probes: the adb sweep found a stray emulator; a check is running.
    store.database
      .prepare(
        "INSERT INTO machine_unregistered_emulators (project,machine,pid,started,kind,port,first_seen_at,last_seen_at,stop_failed_at) VALUES ('second','lab',4242,'1','qemu',5554,?,?,NULL)",
      )
      .run(start, start);
    releases.push(acquireMergeCheckCapacity(store, "second", "check-1"));
    const configs = {
      lab: {
        limit: 3,
        maximum: 8,
        label: "Lab box",
        resources: [["android.emulator", 2]] as const,
      },
      local: { limit: 4, maximum: 24, resources: [] },
    };
    const gates = {
      second: {
        status: "enabled" as const,
        executor: { name: "ci", type: "github" as const, maxConcurrent: 2 },
      },
    };
    const asked: string[][] = [];
    const reader = async (machines: readonly string[]) => {
      asked.push([...machines]);
      return Object.fromEntries(
        machines.flatMap((m) =>
          m in configs ? [[m, configs[m as keyof typeof configs]]] : [],
        ),
      );
    };
    const inline = (now: string, visible?: ReadonlySet<string>) =>
      JSON.stringify(
        executionCapacity(
          store,
          (m) => (m === "lab" ? 3 : 4),
          { forProject: (p) => gates[p as keyof typeof gates] },
          (m) => (m === "lab" ? 8 : 24),
          (m) => (m === "lab" ? "Lab box" : undefined),
          (m) => new Map(m === "lab" ? [["android.emulator", 2] as const] : []),
          "first",
          now,
          visible,
        ),
      );
    let now = "2032-01-01T00:10:00.000Z";
    const snapshots = new ExecutionCapacitySnapshots({
      now: () => now,
      inputs: (at) => executionCapacityInputs(store, at),
      compute: (project, at, visible) =>
        buildCapacityView(
          store,
          {
            project,
            now: at,
            ...(visible ? { visible: [...visible].sort() } : {}),
            mergeGates: gates,
          },
          reader,
        ),
    });
    const member = new Set(["first"]);
    const granted = await snapshots.read("first", member);
    expect(granted.body).toBe(inline(now, member));
    expect(asked).toEqual([["lab", "local"]]);
    const machine = (body: string, id: string) =>
      (
        JSON.parse(body) as {
          agents: {
            machine_id: string;
            label: string;
            limit: number;
            max_limit: number;
            lease_details?: string[];
            merge_check_slots: number;
          }[];
          merge_checks: { machine_id: string; running: number }[];
        }
      ).agents.find((a) => a.machine_id === id);
    const lab = (body: string) => machine(body, "lab");
    expect(lab(granted.body)).toMatchObject({
      label: "Lab box",
      limit: 3,
      max_limit: 8,
    });
    // Another project's holder is named only for a viewer granted it.
    expect(lab(granted.body)?.lease_details?.join("\n")).toMatch(/其它项目/u);
    expect(granted.body).not.toMatch(/second|4242|5554/u);
    const admin = await snapshots.read("first");
    expect(admin.body).toBe(inline(now));
    expect(lab(admin.body)?.lease_details).toEqual([
      expect.stringMatching(/^android\.emulator：项目 second，/u),
      "android.emulator：未登记的模拟器 1 个（项目 second）",
    ]);
    expect(JSON.parse(admin.body).merge_checks).toMatchObject([
      { machine_id: "ci", running: 0, executor_type: "github", limit: 2 },
    ]);
    expect(machine(admin.body, "local")?.merge_check_slots).toBe(2);
    // Once the reservation has ended and the check finished, the next read
    // rebuilds without them.
    now = "2032-01-01T02:00:00.000Z";
    releases.pop()?.();
    store.database.exec("DELETE FROM machine_unregistered_emulators");
    const later = await snapshots.read("first");
    expect(later.body).toBe(inline(now));
    expect(lab(later.body)?.lease_details).toBeUndefined();
    expect(machine(later.body, "local")?.merge_check_slots).toBe(0);
    // A machine that appears between listing and building is asked again.
    let once = true;
    const late = await buildCapacityView(
      store,
      { project: "first", now, mergeGates: gates },
      async (machines) => {
        if (once) {
          once = false;
          store.uow.run((tx) =>
            tx.assignments.put("first", {
              ...assignment(2),
              machine_id: "late",
            } as never),
          );
        }
        asked.push([...machines]);
        return Object.fromEntries(
          machines.map((m) => [
            m,
            { limit: m === "late" ? 2 : 3, maximum: 8, resources: [] },
          ]),
        );
      },
    );
    expect(asked.slice(-2)).toEqual([["lab", "local"], ["late"]]);
    expect(
      (JSON.parse(late) as { agents: { machine_id: string; limit: number }[] })
        .agents,
    ).toMatchObject([
      { machine_id: "lab", limit: 3 },
      { machine_id: "late", limit: 2 },
      { machine_id: "local", limit: 3 },
    ]);
  } finally {
    for (const release of releases) release();
    store.close();
  }
});
