import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  describeConfigReload,
  type LiveProject,
  liveMergeGateConfig,
  liveRunCapacityConfig,
} from "./live-config.js";
import { loadMergeGateConfig } from "./merge-gate-config.js";
import { loadRunCapacityConfig } from "./run-capacity-config.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "cg-live-config-"));
  roots.push(root);
  const configDir = join(root, "config"),
    dataDir = join(root, "data");
  for (const path of [configDir, dataDir]) await mkdir(path, { mode: 0o700 });
  return { root, configDir, dataDir };
}
const checks = (run: string) => [{ name: "test", run }];

async function mergeGate(initial: unknown, registered: string[]) {
  const d = await directory();
  const file = join(d.configDir, "merge-gate.yaml");
  // Distinct sizes keep the file stamp moving even within one mtime tick.
  let version = 0;
  const save = (value: unknown) =>
    writeFile(
      file,
      `${typeof value === "string" ? value : JSON.stringify(value)}\n${"#".repeat(++version)}\n`,
      { mode: 0o600 },
    );
  if (initial !== undefined) await save(initial);
  const projects: LiveProject[] = registered.map((id) => ({
    id,
    base_branch: "main",
  }));
  const load = vi.fn((list: readonly LiveProject[]) =>
    loadMergeGateConfig({
      configDir: d.configDir,
      dataDir: d.dataDir,
      projectIds: list.map((p) => p.id),
    }),
  );
  const live = await liveMergeGateConfig({
    file,
    projects: () => projects,
    load,
  });
  return {
    live,
    load,
    save,
    register: (id: string) => projects.push({ id, base_branch: "main" }),
    unregister: (id: string) =>
      projects.splice(
        projects.findIndex((p) => p.id === id),
        1,
      ),
  };
}

test("a project added to the file while running takes effect; the running project keeps its settings", async () => {
  const g = await mergeGate({ projects: { old: { checks: checks("old") } } }, [
    "old",
  ]);
  const before = g.live.forProject("old");
  expect(before).toMatchObject({ status: "enabled" });
  expect(g.live.forProject("new")).toEqual({ status: "disabled" });
  expect(await g.live.refresh()).toEqual({ status: "unchanged" });
  expect(g.load).toHaveBeenCalledTimes(1);

  g.register("new");
  await g.save({
    projects: {
      old: { checks: checks("old") },
      new: { checks: checks("new") },
    },
  });
  expect(await g.live.refresh()).toEqual({
    status: "applied",
    added: ["new"],
    pending: [],
  });
  expect(g.live.forProject("new")).toMatchObject({
    status: "enabled",
    checks: [{ name: "test", run: "new" }],
  });
  expect(g.live.forProject("old")).toBe(before);
  expect(g.live.errors).toEqual([]);
  expect(g.live.rejected).toEqual([]);
});

test("a section written before its project is registered applies once the project exists", async () => {
  const g = await mergeGate(
    {
      projects: {
        old: { checks: checks("old") },
        early: { checks: checks("early") },
      },
    },
    ["old"],
  );
  expect(g.live.forProject("early")).toMatchObject({
    status: "invalid",
    reason: expect.stringContaining("项目未登记"),
  });
  g.register("early");
  expect(await g.live.refresh()).toMatchObject({
    status: "applied",
    added: ["early"],
  });
  expect(g.live.forProject("early")).toMatchObject({ status: "enabled" });
  expect(g.live.errors).toEqual([]);
});

test.each([
  ["syntax error", "projects: [unclosed", "merge-gate.yaml 语法无效"],
  [
    "a broken new section",
    {
      projects: {
        old: { checks: checks("old") },
        new: { checks: [] },
        other: { checks: checks("other") },
      },
    },
    "项目 new 的合并闸门无效：checks 必须是非空列表",
  ],
  [
    "a broken section of a running project",
    {
      projects: {
        old: { checks: checks("old"), unknown: true },
        new: { checks: checks("new") },
      },
    },
    "项目 old 的合并闸门无效：含有不支持的配置字段",
  ],
])(
  "a file with %s is rejected whole: nothing applies, the old configuration keeps running, the loader's error is visible",
  async (_name, broken, message) => {
    const g = await mergeGate(
      { projects: { old: { checks: checks("old") } } },
      ["old"],
    );
    const before = g.live.forProject("old");
    g.register("new");
    g.register("other");
    await g.save(broken);
    const reload = await g.live.refresh();
    expect(reload).toEqual({
      status: "rejected",
      errors: [expect.stringContaining(message)],
    });
    expect(describeConfigReload("merge-gate.yaml", reload)).toEqual([
      expect.stringMatching(
        /^merge-gate\.yaml 的新内容有错误，整份未生效.*：/u,
      ),
    ]);
    expect(g.live.rejected).toEqual(
      reload.status === "rejected" ? reload.errors : [],
    );
    expect(g.live.forProject("old")).toBe(before);
    expect(g.live.forProject("new")).toEqual({ status: "disabled" });
    expect(g.live.forProject("other")).toEqual({ status: "disabled" });
    expect(g.live.errors).toEqual([]);
    // The same broken version is not re-read every tick.
    expect(await g.live.refresh()).toEqual({ status: "unchanged" });
    // A repaired file applies.
    await g.save({
      projects: {
        old: { checks: checks("old") },
        new: { checks: checks("new") },
        other: { checks: checks("other") },
      },
    });
    expect(await g.live.refresh()).toMatchObject({
      status: "applied",
      added: ["new", "other"],
    });
    expect(g.live.rejected).toEqual([]);
  },
);

test("edits to a running project's section wait for a restart and are reported", async () => {
  const g = await mergeGate({ projects: { old: { checks: checks("old") } } }, [
    "old",
  ]);
  await g.save({ projects: { old: { checks: checks("changed") } } });
  const reload = await g.live.refresh();
  expect(reload).toEqual({ status: "applied", added: [], pending: ["old"] });
  expect(describeConfigReload("merge-gate.yaml", reload)).toEqual([
    "merge-gate.yaml 里已生效的 old 有改动，要重启 server 才生效，运行中保持原配置",
  ]);
  expect(g.live.forProject("old")).toMatchObject({
    checks: [{ name: "test", run: "old" }],
  });
  // Removing it from the file does not stop it either.
  await g.save({ projects: {} });
  expect(await g.live.refresh()).toMatchObject({ pending: ["old"] });
  expect(g.live.forProject("old")).toMatchObject({ status: "enabled" });
});

test("a deleted project leaves the running configuration without a restart", async () => {
  const g = await mergeGate(
    {
      projects: {
        old: { checks: checks("old") },
        gone: { checks: checks("gone") },
      },
    },
    ["old", "gone"],
  );
  const before = g.live.forProject("old");
  expect(g.live.forProject("gone")).toMatchObject({ status: "enabled" });
  // project delete removes the section first, then the project.
  await g.save({ projects: { old: { checks: checks("old") } } });
  expect(await g.live.refresh()).toMatchObject({ pending: ["gone"] });
  g.unregister("gone");
  expect(await g.live.refresh()).toEqual({
    status: "applied",
    added: [],
    pending: [],
  });
  expect(g.live.forProject("gone")).toEqual({ status: "disabled" });
  expect(g.live.forProject("old")).toBe(before);
});

test("a file that was broken at startup applies in full once repaired", async () => {
  const g = await mergeGate("projects: [unclosed", ["old"]);
  expect(g.live.forProject("old")).toMatchObject({ status: "invalid" });
  expect(g.live.errors).toEqual([expect.stringContaining("语法无效")]);
  await g.save({ projects: { old: { checks: checks("old") } } });
  expect(await g.live.refresh()).toMatchObject({ added: ["old"] });
  expect(g.live.forProject("old")).toMatchObject({ status: "enabled" });
  expect(g.live.errors).toEqual([]);
});

test("a project created after a missing file gets a gate once the file appears", async () => {
  const g = await mergeGate(undefined, ["old"]);
  expect(g.live.forProject("old")).toEqual({ status: "disabled" });
  await g.save({ projects: { old: { checks: checks("old") } } });
  expect(await g.live.refresh()).toMatchObject({ added: ["old"] });
});

async function capacity(initial: string) {
  const d = await directory();
  const file = join(d.configDir, "run-capacity.yaml");
  let version = 0;
  const save = (text: string) =>
    writeFile(file, `${text}\n${"#".repeat(++version)}\n`, { mode: 0o600 });
  await save(initial);
  const live = await liveRunCapacityConfig({
    file,
    load: () => loadRunCapacityConfig({ configDir: d.configDir }),
  });
  return { live, save };
}

test("run capacity: new machines and project quotas are added live; existing ones and timings wait for a restart", async () => {
  const c = await capacity(
    [
      "inbox_stall_after_minutes: 7",
      "machines:",
      "  local:",
      "    limit: 3",
      "    projects:",
      "      old: { limit: 1 }",
    ].join("\n"),
  );
  expect(c.live.forMachine("local")).toBe(3);
  expect(c.live.projectQuota("local", "old")?.limit).toBe(1);
  expect(c.live.projectQuota("local", "new")).toBeUndefined();
  await c.save(
    [
      "inbox_stall_after_minutes: 9",
      "machines:",
      "  local:",
      "    limit: 5",
      "    projects:",
      "      old: { limit: 2 }",
      "      new: { limit: 1 }",
      "  mac:",
      "    limit: 2",
      "    display_name: Mac",
    ].join("\n"),
  );
  const reload = await c.live.refresh();
  expect(reload).toEqual({
    status: "applied",
    added: ["local/new", "mac"],
    pending: ["local", "local/old"],
  });
  expect(c.live.projectQuota("local", "new")?.limit).toBe(1);
  expect(c.live.forMachine("mac")).toBe(2);
  expect(c.live.displayNameForMachine("mac")).toBe("Mac");
  expect(c.live.forMachine("local")).toBe(3);
  expect(c.live.projectQuota("local", "old")?.limit).toBe(1);
  expect(c.live.inboxStallAfterMs).toBe(7 * 60_000);
  expect(c.live.configured).toEqual(
    new Map([
      ["local", ["old", "new"]],
      ["mac", []],
    ]),
  );
});

test("run capacity: an invalid file is rejected whole and dispatch keeps the old limits", async () => {
  const c = await capacity("machines:\n  local:\n    limit: 3");
  await c.save("machines:\n  local:\n    limit: 3\n  mac:\n    limit: 0");
  const reload = await c.live.refresh();
  expect(reload).toEqual({
    status: "rejected",
    errors: [expect.stringContaining("run-capacity.yaml 必须包含 machines")],
  });
  expect(c.live.errors).toEqual([]);
  expect(c.live.rejected).toHaveLength(1);
  expect(c.live.forMachine("local")).toBe(3);
  expect(c.live.forMachine("mac")).toBe(4);
});

test("run capacity: a file broken at startup stops dispatch until a valid version applies in full", async () => {
  const c = await capacity("machines: [");
  expect(c.live.forMachine("local")).toBe(0);
  await c.save("machines:\n  local:\n    limit: 3");
  expect(await c.live.refresh()).toMatchObject({
    status: "applied",
    added: ["local"],
  });
  expect(c.live.errors).toEqual([]);
  expect(c.live.forMachine("local")).toBe(3);
});
