/**
 * C-1040 integration: a project created while the server runs gets its merge
 * gate section from the template and is merge-checked without a restart.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPublicationGuard } from "@cardigan/domain";
import { latestMergeCheck, type MergePlan } from "@cardigan/domain";
import type { CentralProject, PreparedMerge } from "@cardigan/git-service";
import {
  addMergeGateProject,
  type CheckoutInput,
  GITHUB_CHECK_NAMES,
  githubCheckRunName,
  type LiveProject,
  liveMergeGateConfig,
  loadMergeGateConfig,
  mergeGateConfigPath,
} from "@cardigan/host";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  acceptThroughMergeGate,
  type M4Fixture,
  m4Fixture,
  m4Scenario,
} from "./m4-fixtures.js";
import { MergeChecks } from "./merge-checks.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const STEPS = [
  "Set up job",
  "Checkout candidate",
  "Verify candidate identity",
  "Setup Node",
  ...GITHUB_CHECK_NAMES,
  "Post Setup Node",
  "Post Checkout candidate",
  "Complete job",
];

/** The host as it runs: an existing project with its own GitHub executor. */
async function runningHost() {
  const root = await mkdtemp(join(tmpdir(), "cg-gate-live-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config"),
    dataDir = join(root, "data");
  for (const path of [configDir, dataDir, join(dataDir, "github")])
    await mkdir(path, { mode: 0o700 });
  await writeFile(join(dataDir, "github", "app.pem"), "fictional", {
    mode: 0o600,
  });
  const store = Store.open({ dataDir });
  cleanup.push(() => store.close());
  store.createProject({ id: "p-old", name: "Existing" });
  const app = {
    app_id: 11,
    installation_id: 22,
    private_key_file: "github/app.pem",
    bot_login: "cardigan-app[bot]",
  };
  const file = mergeGateConfigPath({ configDir });
  const original = JSON.stringify({
    projects: {
      "p-old": {
        executor: "github-old",
        checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
      },
    },
    executors: {
      "github-old": {
        type: "github",
        repo: "owner/old",
        workflow: ".github/workflows/check.yml",
        ...app,
      },
    },
  });
  await writeFile(file, original, { mode: 0o600 });
  const projects = (): LiveProject[] =>
    store
      .listProjects()
      .map((p) => ({ id: p.id, base_branch: p.base_branch ?? "main" }));
  const live = await liveMergeGateConfig({
    file,
    projects,
    load: (list) =>
      loadMergeGateConfig({
        configDir,
        dataDir,
        projectIds: list.map((p) => p.id),
        baseBranches: Object.fromEntries(
          list.map((p) => [p.id, p.base_branch]),
        ),
      }),
  });
  return { configDir, dataDir, file, original, projects, live };
}

function fakeGithub(botLogin: string) {
  let inputs: Readonly<Record<string, string>> = {};
  const run = () => ({
    id: 321,
    run_attempt: 1,
    path: ".github/workflows/cardigan-check.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: "a".repeat(40),
    actor: { login: botLogin },
    display_title: githubCheckRunName(inputs),
    html_url: "https://github.com/owner/new/actions/runs/321",
    created_at: "2030-01-01T00:00:00.000Z",
    status: "completed",
    conclusion: "success",
  });
  return {
    token: vi.fn(async () => "ghs_synthetic"),
    dispatch: vi.fn(
      async (_ref: string, value: Readonly<Record<string, string>>) => {
        inputs = value;
        return 321;
      },
    ),
    run: vi.fn(async () => run()),
    runs: vi.fn(async () => []),
    pollRuns: vi.fn(async () => ({
      unchanged: false,
      runs: [run()],
      etag: "x",
    })),
    jobs: vi.fn(async () => [
      {
        id: 654,
        run_id: 321,
        run_attempt: 1,
        head_sha: "a".repeat(40),
        name: "check",
        status: "completed",
        conclusion: "success",
        steps: STEPS.map((name, index) => ({
          name,
          number: index + 1,
          status: "completed",
          conclusion: "success",
        })),
      },
    ]),
    cancel: vi.fn(async () => {}),
    jobLog: vi.fn(async () => {}),
  };
}

function gate(
  f: M4Fixture,
  configuration: MergeChecks["options"]["configuration"],
) {
  const base = "a".repeat(40),
    tree = "c".repeat(40),
    sha = "b".repeat(40);
  const run = vi.fn(async (input: CheckoutInput) => {
    input.onReady?.();
    throw new Error("A GitHub project must not run checks on the host");
  });
  const git = {
    projectOf: (id: string) => ({
      project_id: id,
      source_repo: "fixture",
      base_branch: "main",
    }),
    sync: vi.fn(async () => "up_to_date" as const),
    merge: vi.fn(async () => {
      throw new Error("Legacy merge must not be used");
    }),
    baseline: vi.fn(async () => base),
    prepare: vi.fn(
      async (_p: CentralProject, _plan: MergePlan): Promise<PreparedMerge> => ({
        status: "candidate",
        candidate_sha: sha,
        tree_sha: tree,
        previous_sha: base,
      }),
    ),
    publish: vi.fn(
      async (
        _p: CentralProject,
        _completion: string,
        candidate: Extract<PreparedMerge, { status: "candidate" }>,
        guard: GitPublicationGuard,
      ) =>
        guard(() => {})
          ? {
              status: "merged" as const,
              merge_sha: candidate.candidate_sha,
              tree_sha: candidate.tree_sha,
              previous_sha: candidate.previous_sha,
            }
          : { status: "stale" as const },
    ),
    distribute: vi.fn(async () => {}),
    changedPaths: vi.fn(async (): Promise<readonly string[]> => ["src/a.ts"]),
    readCandidateTests: vi.fn(async (_p: CentralProject, commit: string) => ({
      candidate_sha: commit,
      tree_sha: tree,
      files: [],
    })),
    readWorkspace: vi.fn(async () => []),
    pushCheckCandidate: vi.fn(async () => ({ status: "pushed" as const })),
    deleteCheckCandidate: vi.fn(async () => true),
    isBaselineAncestor: vi.fn(async () => true),
  };
  const errors = vi.fn();
  const client = fakeGithub("cardigan-app[bot]");
  const checks = new MergeChecks({
    recoveryInspectionIntervalMs: 60_000,
    sweep: vi.fn(async () => {}),
    recover: vi.fn(async (_execution, request) => {
      request.confirmAbsence();
      return { status: "cleaned", reason: "complete", processes: [] };
    }),
    store: f.store,
    execution: { mode: "local" as const, dataDir: f.dataDir },
    git,
    run,
    clock: f.clock,
    onError: errors,
    report: vi.fn(),
    configuration,
    githubClient: () => client as never,
  } as ConstructorParameters<typeof MergeChecks>[0]);
  cleanup.push(() => checks.stop());
  return { checks, git, run, errors, client };
}

test("a project created while running is merge-checked through its generated GitHub executor without a restart", async () => {
  const host = await runningHost();
  const before = host.live.forProject("p-old");
  expect(before).toMatchObject({ status: "enabled" });

  // `cardigan project create` while the server runs: same database, new project.
  let now = Date.parse("2030-01-01T00:00:00Z");
  const f = m4Fixture({
    project_id: "p-new",
    dataDir: host.dataDir,
    clock: { now: () => new Date(now).toISOString() },
  });
  cleanup.push(() => f.close());
  const scenario = m4Scenario(f, "auto");
  const { completion } = await acceptThroughMergeGate(
    f,
    scenario,
    "a".repeat(40),
  );
  const check = () =>
    latestMergeCheck(f.state().events, scenario.card.id, completion.id);

  // Without a section the new project has no merge gate yet.
  expect(host.live.forProject("p-new")).toEqual({ status: "disabled" });
  expect(await host.live.refresh()).toMatchObject({
    status: "applied",
    added: [],
  });

  expect(
    await addMergeGateProject({
      project: "p-new",
      repo: "owner/new",
      dataDir: host.dataDir,
      configDir: host.configDir,
      projects: host.projects(),
    }),
  ).toMatchObject({ status: "written", executor: "github-actions-p-new" });
  expect(await host.live.refresh()).toEqual({
    status: "applied",
    added: ["p-new"],
    pending: [],
  });
  expect(host.live.forProject("p-old")).toBe(before);

  const g = gate(f, host.live);
  const round = await g.checks.schedule([f.project_id]);
  await vi.waitFor(() => expect(check()?.status).toBe("running"));
  now += 20_000;
  await g.checks.schedule([f.project_id]);
  await round.done;
  expect(check()?.executor).toEqual({
    name: "github-actions-p-new",
    type: "github",
  });
  expect(check()?.checks.map((step) => step.status)).toEqual(
    Array(6).fill("passed"),
  );
  expect(g.client.dispatch).toHaveBeenCalledOnce();
  expect(g.git.pushCheckCandidate).toHaveBeenCalledOnce();
  expect(g.run).not.toHaveBeenCalled();
  expect(g.errors).not.toHaveBeenCalled();
});

test("a broken generated section never reaches the running server; other projects keep checking", async () => {
  const host = await runningHost();
  const before = host.live.forProject("p-old");
  const f = m4Fixture({ project_id: "p-new", dataDir: host.dataDir });
  cleanup.push(() => f.close());
  // The template's executor would point at an App key that is not on the host.
  const result = await addMergeGateProject({
    project: "p-new",
    repo: "owner/new",
    dataDir: host.dataDir,
    configDir: host.configDir,
    projects: host.projects(),
    app: {
      appId: 1,
      installationId: 2,
      privateKeyFile: "github/missing.pem",
      botLogin: "other[bot]",
    },
  });
  expect(result).toEqual({
    status: "invalid",
    errors: expect.arrayContaining([
      expect.stringContaining("private_key_file 无效"),
    ]),
  });
  expect(await readFile(host.file, "utf8")).toBe(host.original);
  expect(await host.live.refresh()).toMatchObject({ status: "applied" });
  expect(host.live.forProject("p-old")).toBe(before);
  expect(host.live.forProject("p-new")).toEqual({ status: "disabled" });
});
