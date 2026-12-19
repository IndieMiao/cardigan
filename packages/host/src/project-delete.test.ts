import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  existingProjectPaths,
  projectDataPaths,
  removeProjectPaths,
} from "./project-delete.js";

let root: string, data: string, agent: string, outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cg-project-delete-"));
  data = join(root, "data");
  agent = join(root, "agent");
  outside = join(root, "outside");
  for (const dir of [data, agent, outside]) mkdirSync(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const execution = () =>
  ({
    mode: "agent-ssh",
    dataDir: data,
    agentRoot: agent,
    gid: 0,
    machine: "cardigan-agent",
    identityFile: join(root, "id"),
    knownHostsFile: join(root, "known_hosts"),
  }) as const;

test("the project's own paths go; other projects' and outside paths stay", async () => {
  for (const path of ["repos/demo/a", "central/demo.git/b", "repos/other/c"])
    mkdirSync(join(data, path), { recursive: true });
  mkdirSync(join(agent, "worktrees", "demo", "A-1"), { recursive: true });
  const paths = await existingProjectPaths(data, "demo", {
    execution: execution(),
  });
  expect(paths.sort()).toEqual(
    [
      join(data, "repos", "demo"),
      join(data, "central", "demo.git"),
      join(agent, "worktrees", "demo"),
    ].sort(),
  );
  const result = await removeProjectPaths({
    dataDir: data,
    project: "demo",
    paths: [...paths, outside],
    execution: execution(),
    agentCommand: async () => ({ file: "true", args: [] }),
    run: async () => "{}",
  });
  expect(result.left).toEqual([
    { path: outside, reason: "不在数据目录或 Agent 根目录下，没有动" },
  ]);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  expect(existsSync(join(data, "repos", "other", "c"))).toBe(true);
  expect(existsSync(outside)).toBe(true);
  expect(projectDataPaths("demo")).toContain(join("repos", "demo"));
});

test("a parent the Agent account turned into a link is not followed", async () => {
  mkdirSync(join(outside, "demo", "keep"), { recursive: true });
  symlinkSync(outside, join(agent, "builds"));
  const target = join(agent, "builds", "demo");
  const result = await removeProjectPaths({
    dataDir: data,
    project: "demo",
    paths: [target],
    execution: execution(),
    agentCommand: async () => ({ file: "true", args: [] }),
    run: async () => "{}",
  });
  expect(result).toEqual({
    removed: [],
    left: [{ path: target, reason: "上级目录是链接，没有动" }],
  });
  expect(existsSync(join(outside, "demo", "keep"))).toBe(true);
});
