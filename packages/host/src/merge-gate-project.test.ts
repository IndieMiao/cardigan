import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { parse } from "yaml";
import { loadMergeGateConfig } from "./merge-gate-config.js";
import {
  addMergeGateProject,
  defaultGithubExecutorName,
  githubProjectTemplate,
  removeMergeGateProject,
} from "./merge-gate-project.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const app = {
  type: "github",
  repo: "owner/old",
  workflow: ".github/workflows/cardigan-check.yml",
  app_id: 11,
  installation_id: 22,
  private_key_file: "github/app.pem",
  bot_login: "cardigan-app[bot]",
  max_concurrent: 2,
};
const EXISTING = [
  "# host notes stay",
  "projects:",
  "  old:",
  "    executor: github-old",
  "    checks:",
  "      - name: test",
  "        run: 'true'",
  "executors:",
  "  github-old:",
  ...Object.entries(app).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`),
  "",
].join("\n");

async function fixture(source: string | null = EXISTING) {
  const root = await mkdtemp(join(tmpdir(), "cg-gate-project-"));
  roots.push(root);
  const configDir = join(root, "config"),
    dataDir = join(root, "data");
  for (const path of [configDir, dataDir, join(dataDir, "github")])
    await mkdir(path, { mode: 0o700 });
  for (const name of ["app.pem", "deploy.key", "known_hosts"])
    await writeFile(join(dataDir, "github", name), "fictional", {
      mode: 0o600,
    });
  const file = join(configDir, "merge-gate.yaml");
  if (source !== null) await writeFile(file, source, { mode: 0o600 });
  const projects = ["old", "new"].map((id) => ({ id, base_branch: "main" }));
  const add = (input: Partial<Parameters<typeof addMergeGateProject>[0]>) =>
    addMergeGateProject({
      project: "new",
      repo: "owner/new",
      dataDir,
      configDir,
      projects,
      ...input,
    });
  const load = () =>
    loadMergeGateConfig({
      configDir,
      dataDir,
      projectIds: projects.map((p) => p.id),
    });
  const remove = (project: string) =>
    removeMergeGateProject({ project, dataDir, configDir, projects });
  return { file, dataDir, add, load, remove };
}

test("the generated section follows docs/templates/merge-gate-github-executor.yaml", async () => {
  const template = parse(
    await readFile(
      new URL(
        "../../../docs/templates/merge-gate-github-executor.yaml",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    projects: Record<string, Record<string, unknown>>;
    executors: Record<string, Record<string, unknown>>;
  };
  const project = template.projects["<project_id>"];
  const executor = template.executors["github-actions-<project_id>"];
  const generated = githubProjectTemplate({
    repo: "owner/repo",
    executor: "github-actions-p",
    app: {
      appId: 1,
      installationId: 2,
      privateKeyFile: "app.pem",
      botLogin: "a[bot]",
    },
    push: { keyFile: "deploy.key", knownHostsFile: "known_hosts" },
  });
  expect(Object.keys(generated.project)).toEqual(Object.keys(project ?? {}));
  expect(generated.project.checks).toEqual(project?.checks);
  expect(Object.keys(generated.project.push ?? {})).toEqual(
    Object.keys((project?.push as object) ?? {}),
  );
  expect(Object.keys(generated.executor)).toEqual(Object.keys(executor ?? {}));
  for (const key of ["type", "workflow", "max_concurrent", "step_contract"])
    expect(generated.executor[key as keyof typeof generated.executor]).toEqual(
      executor?.[key],
    );
  expect(defaultGithubExecutorName("sensen-godot")).toBe(
    "github-actions-sensen-godot",
  );
  expect(defaultGithubExecutorName("a.b")).toBe("github-actions-a-b");
  expect(defaultGithubExecutorName(`p${"x".repeat(40)}`)).toMatch(
    /^gh-px{28}$/u,
  );
});

test("writes the new project and its own executor, keeps everything else, and the result loads enabled", async () => {
  const f = await fixture();
  const result = await f.add({
    push: {
      keyFile: "github/deploy.key",
      knownHostsFile: "github/known_hosts",
    },
  });
  expect(result).toEqual({
    status: "written",
    file: f.file,
    executor: "github-actions-new",
  });
  const text = await readFile(f.file, "utf8");
  expect(text).toContain("# host notes stay");
  const config = await f.load();
  expect(config.errors).toEqual([]);
  expect(config.forProject("old")).toMatchObject({
    status: "enabled",
    executor: { name: "github-old" },
  });
  expect(config.forProject("new")).toMatchObject({
    status: "enabled",
    checks: ["install", "build", "test", "lint", "deps", "e2e"].map((name) => ({
      name,
      run: "true",
    })),
    push: [{ remote: "git@github.com:owner/new.git" }],
    executor: {
      name: "github-actions-new",
      type: "github",
      repo: "owner/new",
      appId: 11,
      installationId: 22,
      botLogin: "cardigan-app[bot]",
      maxConcurrent: 2,
    },
  });
});

test("a missing file is created with only the new project", async () => {
  const f = await fixture(null);
  const result = await f.add({
    app: {
      appId: 1,
      installationId: 2,
      privateKeyFile: "github/app.pem",
      botLogin: "app[bot]",
    },
  });
  expect(result.status).toBe("written");
  const config = await f.load();
  expect(config.forProject("new")).toMatchObject({ status: "enabled" });
  expect(config.forProject("old")).toEqual({ status: "disabled" });
});

test.each([
  [
    "an unregistered project",
    { project: "ghost" },
    "项目 ghost 的合并闸门无效：项目未登记",
  ],
  [
    "a private key that is not on the host",
    {
      app: {
        appId: 1,
        installationId: 2,
        privateKeyFile: "github/missing.pem",
        botLogin: "app[bot]",
      },
    },
    "private_key_file 无效",
  ],
  ["an existing project", { project: "old" }, "已有项目 old 的段落，不覆盖"],
  [
    "an executor name in use",
    { executor: "github-old" },
    "已有执行器 github-old",
  ],
  ["an invalid repository", { repo: "owner" }, "仓库须写成 owner/repo"],
  [
    "an unknown App source",
    { appFrom: "nothing" },
    "没有名为 nothing 的 GitHub 执行器",
  ],
])(
  "%s leaves the file untouched and returns the error text",
  async (_name, input, message) => {
    const f = await fixture();
    const result = await f.add(input);
    expect(result).toEqual({
      status: "invalid",
      errors: expect.arrayContaining([expect.stringContaining(message)]),
    });
    expect(await readFile(f.file, "utf8")).toBe(EXISTING);
  },
);

test("with several App identities in use the caller must pick one", async () => {
  const f = await fixture(
    `${EXISTING}  github-other:\n${Object.entries({ ...app, app_id: 99 })
      .map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)
      .join("\n")}\n`,
  );
  expect(await f.add({})).toEqual({
    status: "invalid",
    errors: [expect.stringContaining("2 套 GitHub App 身份")],
  });
  expect(await f.add({ appFrom: "github-other" })).toMatchObject({
    status: "written",
  });
  expect((await f.load()).forProject("new")).toMatchObject({
    executor: { appId: 99 },
  });
});

test("removing a project takes its section and own executor out and lists its push credentials", async () => {
  const f = await fixture();
  await f.add({
    push: {
      keyFile: "github/deploy.key",
      knownHostsFile: "github/known_hosts",
    },
  });
  const result = await f.remove("new");
  expect(result).toEqual({
    status: "removed",
    file: f.file,
    executor: "github-actions-new",
    credentials: [
      "github/deploy.key",
      "github/deploy.key.pub",
      "github/known_hosts",
    ],
  });
  const text = await readFile(f.file, "utf8");
  expect(text).toBe(EXISTING);
  const config = await f.load();
  expect(config.errors).toEqual([]);
  expect(config.forProject("new")).toEqual({ status: "disabled" });
  expect(config.forProject("old")).toMatchObject({ status: "enabled" });
  expect(await f.remove("new")).toEqual({ status: "absent" });
});

test("an executor or credential another project still uses stays", async () => {
  const f = await fixture(
    `${EXISTING.replace(
      "    executor: github-old\n",
      "    executor: github-old\n    push:\n      remote: git@github.com:owner/old.git\n      key_file: github/deploy.key\n      known_hosts_file: github/known_hosts\n",
    )}`,
  );
  expect(await f.remove("old")).toEqual({
    status: "removed",
    file: f.file,
    executor: "github-old",
    credentials: [
      "github/deploy.key",
      "github/deploy.key.pub",
      "github/known_hosts",
    ],
  });
  const shared = await fixture(
    EXISTING.replace(
      "executors:",
      "  new:\n    executor: github-old\n    checks:\n      - name: test\n        run: 'true'\nexecutors:",
    ),
  );
  const result = await shared.remove("new");
  expect(result).toEqual({
    status: "removed",
    file: shared.file,
    credentials: [],
  });
  expect(await readFile(shared.file, "utf8")).toContain("github-old:");
});
