import type { Employee, Role } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  missingHarnessGuidance,
  missingProjectHarnesses,
  projectHarnessUses,
} from "./project-harnesses.js";

const at = "2026-12-20T00:00:00.000Z";
const role = (role_id: string, over: Partial<Role> = {}): Role => ({
  role_id,
  version: 1,
  display_name: role_id,
  kind: "produce",
  core_prompt: "Fixture",
  harness: "codex",
  launch_profile_ref: "codex-default",
  allowed_tools: ["whoami"],
  capabilities: [],
  abilities: [],
  worktree: "write",
  required_machine_tags: [],
  ...over,
});
const launch = {
  profiles: {
    "codex-default": { harness: "codex" },
    opus: { harness: "claude-code" },
    "pi-deepseek": { harness: "pi" },
  },
} as unknown as Parameters<typeof projectHarnessUses>[2];

let store: Store;
let employees = 0;
function employee(role_id: string, over: Partial<Employee> = {}) {
  const value: Employee = {
    id: `E-${++employees}`,
    name: `employee-${employees}`,
    title: "",
    bio: "",
    avatar: null,
    role_id,
    projects: ["example"],
    launch_profile_ref: null,
    status: "active",
    created_at: at,
    updated_at: at,
    ...over,
  };
  store.uow.run((tx) => tx.employees.put(value));
}
function roles(...values: Role[]) {
  store.uow.run((tx) => {
    for (const value of values)
      tx.roles.put("example", { ...value, role_version: value.version });
  });
}
function machine(tags: string[]) {
  store.uow.run((tx) =>
    tx.machines.put("example", {
      id: "worker-a",
      label: "worker-a",
      herdr_machine: "worker-a",
      os: "linux",
      arch: "x64",
      tags,
      max_assignments: 2,
      status: "offline",
      last_seen: at,
    }),
  );
}
const harnesses = (machineId?: string) =>
  projectHarnessUses(store, "example", launch, machineId).map((u) => ({
    harness: u.harness,
    profiles: u.profiles,
  }));

beforeEach(() => {
  store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: "example" });
  employees = 0;
});
afterEach(() => store.close());

test("employee overrides decide the harness; a role nobody staffs uses its own profile", () => {
  roles(
    role("coder"),
    role("reviewer", { kind: "verify", launch_profile_ref: "opus" }),
    role("tester", { launch_profile_ref: "pi-deepseek" }),
  );
  employee("coder");
  employee("coder", { launch_profile_ref: "opus" });
  // Every reviewer overrides the role default, so codex is not needed for it.
  employee("reviewer", { launch_profile_ref: "opus" });
  expect(harnesses()).toEqual([
    {
      harness: "claude-code",
      profiles: [{ profile: "opus", roles: ["coder", "reviewer"] }],
    },
    {
      harness: "codex",
      profiles: [{ profile: "codex-default", roles: ["coder"] }],
    },
    {
      harness: "pi",
      profiles: [{ profile: "pi-deepseek", roles: ["tester"] }],
    },
  ]);
});

test("standing, inactive and tag-excluded roles, other projects' and inactive employees do not count", () => {
  roles(
    role("coder"),
    role("pm", { kind: "standing", launch_profile_ref: "opus" }),
    role("old", { status: "inactive", launch_profile_ref: "opus" }),
    role("android", {
      launch_profile_ref: "pi-deepseek",
      required_machine_tags: ["android"],
    }),
    role("ghost", { launch_profile_ref: "missing-profile" }),
  );
  employee("coder");
  employee("coder", { projects: ["other"], launch_profile_ref: "opus" });
  employee("coder", { status: "inactive", launch_profile_ref: "opus" });
  machine([]);
  expect(harnesses("worker-a")).toEqual([
    {
      harness: "codex",
      profiles: [{ profile: "codex-default", roles: ["coder"] }],
    },
  ]);
  // Without a machine (or with the tag) the tagged role counts.
  machine(["android"]);
  expect(harnesses("worker-a").map((u) => u.harness)).toEqual(["codex", "pi"]);
  expect(projectHarnessUses(store, "example", undefined, "worker-a")).toEqual(
    [],
  );
});

test("only a fresh capability with a version satisfies a harness, and guidance names it", () => {
  roles(role("coder"), role("reviewer", { launch_profile_ref: "opus" }));
  const uses = projectHarnessUses(store, "example", launch);
  const cap = (
    key: string,
    available = true,
    version: string | null = "1",
  ) => ({
    key,
    version,
    available,
  });
  expect(
    missingProjectHarnesses(uses, [
      cap("harness.codex"),
      cap("harness.claude-code"),
    ]),
  ).toEqual([]);
  // Unused harnesses do not matter; stale or versionless ones do not satisfy.
  for (const caps of [
    [cap("harness.codex"), cap("harness.pi")],
    [cap("harness.codex"), cap("harness.claude-code", false)],
    [cap("harness.codex"), cap("harness.claude-code", true, null)],
  ])
    expect(missingProjectHarnesses(uses, caps).map((u) => u.harness)).toEqual([
      "claude-code",
    ]);
  const text = missingHarnessGuidance(
    missingProjectHarnesses(uses, [cap("harness.codex")]),
    {
      user: "cg_example",
      path: "/home/cg_example/.local/bin:/usr/bin:/bin",
      recheck: "cardigan worker check --project example --machine worker-a",
    },
  );
  expect(text).toContain(
    "缺 claude-code（命令 claude）：启动配置 opus（角色 reviewer）要用它，worker 账号 cg_example 上 claude --version 没有读到版本。",
  );
  expect(text).toContain("PATH（/home/cg_example/.local/bin:/usr/bin:/bin）");
  expect(text).toContain(
    "重跑 cardigan worker check --project example --machine worker-a",
  );
  expect(text).not.toContain("codex");
});
