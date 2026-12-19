import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GithubBootstrapError,
  type GithubBootstrapInput,
  type GithubBootstrapResult,
  parseGithubStepContract,
  renderCheckWorkflow,
  writeBootstrapState,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_TOOLS } from "./command-access.js";
import type { CliIo } from "./io.js";
import { checkWorkflowSource } from "./project-doctor.js";
import { runProjectGithubBootstrap } from "./project-github.js";

let dataDir: string, out: string[], err: string[], io: CliIo;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-cli-github-"));
  out = [];
  err = [];
  io = {
    env: { CARDIGAN_DATA_DIR: dataDir, PATH: process.env.PATH },
    cwd: dataDir,
    platform: "linux",
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  } as CliIo;
  const store = Store.open({ dataDir });
  store.createProject({ id: "demo" });
  store.close();
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const actions = () => {
  const store = Store.open({ dataDir });
  try {
    return store.uow.read((tx) => loadCommandState(tx, "demo")).human_actions;
  } finally {
    store.close();
  }
};
const result = (app: GithubBootstrapResult["app"]): GithubBootstrapResult => ({
  repo: { owner: "IndieMiao", name: "demo" },
  created: true,
  remote: "git@github.com:IndieMiao/demo.git",
  htmlUrl: "https://github.com/IndieMiao/demo",
  baseBranch: "main",
  keyFile: "merge-gate/demo.deploy-key",
  knownHostsFile: "merge-gate/demo.known_hosts",
  workflow: "committed",
  app,
  state: { version: 1, project: "demo", steps: {} },
});
const missing = {
  status: "missing",
  slug: "cardigan-checks",
  installUrl: "https://github.com/apps/cardigan-checks/installations/new",
} as const;

test("human-only command", () => {
  expect(CLI_TOOLS["project github-bootstrap"]).toBeNull();
});

test("passes the inputs through, prints the push route and puts the install link in Needs You", async () => {
  const seen: GithubBootstrapInput[] = [];
  const code = await runProjectGithubBootstrap(
    ["--app-id", "1234", "--app-key-file", "app.pem", "--project", "demo"],
    io,
    {
      bootstrap: async (input) => {
        seen.push(input);
        input.progress?.("repo", "私有仓库 IndieMiao/demo 已就绪");
        return { ...result(missing), checks: "blank" };
      },
    },
  );
  expect(code).toBe(0);
  expect(seen[0]).toMatchObject({
    project: "demo",
    app: { appId: 1234, privateKeyFile: "app.pem" },
  });
  expect(seen[0]?.repoUrl).toBeUndefined();
  const text = out.join("\n");
  expect(text).toContain("✓ repo：私有仓库 IndieMiao/demo 已就绪");
  expect(text).toContain("key_file: merge-gate/demo.deploy-key");
  expect(text).toContain("六步命令都是 true");
  expect(text).toContain(missing.installUrl);
  const [action] = actions();
  expect(action).toMatchObject({ status: "open", category: "account" });
  expect(action?.instructions).toContain(`(${missing.installUrl})`);
});

test("--wait rechecks until the App covers the repository, then closes the to-do", async () => {
  let checks = 0;
  const code = await runProjectGithubBootstrap(
    [
      "--repo",
      "git@github.com:IndieMiao/demo.git",
      "--app-id",
      "1",
      "--app-key-file",
      "k",
      "--wait",
    ],
    io,
    {
      bootstrap: async () => result(missing),
      sleep: async () => undefined,
      recheck: async () => {
        checks++;
        const covered = checks >= 2;
        return {
          state: {
            version: 1,
            project: "demo",
            repo: "IndieMiao/demo",
            steps: {},
          },
          coverage: covered
            ? { status: "covered", slug: "cardigan-checks", installationId: 99 }
            : missing,
        };
      },
    },
  );
  expect(code).toBe(0);
  expect(checks).toBe(2);
  expect(out.join("\n")).toContain("installation_id: 99");
  expect(actions()).toEqual([
    expect.objectContaining({
      status: "cancelled",
      cancellation: expect.objectContaining({ source: "github_app_rechecked" }),
    }),
  ]);
});

test("--wait stops when the server patrol already recorded the installation", async () => {
  await writeBootstrapState(dataDir, {
    version: 1,
    project: "demo",
    repo: "IndieMiao/demo",
    app: {
      app_id: 1,
      private_key_file: "k",
      status: "covered",
      installation_id: 7,
    },
    steps: {},
  });
  const code = await runProjectGithubBootstrap(
    ["--app-id", "1", "--app-key-file", "k", "--wait"],
    io,
    {
      bootstrap: async () => result(missing),
      sleep: async () => undefined,
      recheck: async () => undefined,
    },
  );
  expect(code).toBe(0);
  expect(out.join("\n")).toContain("installation_id: 7");
});

test("a failed step names the step and the reason, exit 1", async () => {
  const code = await runProjectGithubBootstrap([], io, {
    bootstrap: async () => {
      throw new GithubBootstrapError(
        "repo",
        "GitHub 上 IndieMiao/demo 已经存在，没有改动它",
      );
    },
  });
  expect(code).toBe(1);
  expect(err.join("\n")).toContain("✗ repo：GitHub 上 IndieMiao/demo 已经存在");
  expect(actions()).toEqual([]);
});

test("without an App the coverage check is skipped", async () => {
  const code = await runProjectGithubBootstrap([], io, {
    bootstrap: async () => result({ status: "skipped" }),
  });
  expect(code).toBe(0);
  expect(out.join("\n")).toContain("跳过 App 覆盖检查");
  expect(actions()).toEqual([]);
});

test("conflicting or half-given flags are usage errors", async () => {
  for (const args of [
    ["--repo", "x", "--name", "y"],
    ["--app-id", "1"],
    ["--app-executor", "gh", "--app-id", "1", "--app-key-file", "k"],
    ["--bogus", "1"],
  ])
    await expect(runProjectGithubBootstrap(args, io)).rejects.toThrow();
});

test("the generated workflow passes the doctor's workflow check", () => {
  const steps = [
    "Checkout candidate",
    "Verify candidate identity",
    "Setup Node",
    "install",
    "build",
    "test",
    "lint",
    "deps",
    "e2e",
  ];
  expect(
    checkWorkflowSource(renderCheckWorkflow({ test: "npm test" }), {
      branch: "main",
      contract: parseGithubStepContract({
        steps,
        post_steps: ["Post Setup Node", "Post Checkout candidate"],
      }),
    }),
  ).toEqual([]);
});
