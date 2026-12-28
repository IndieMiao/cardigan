import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prechecks,
  prepareCheck,
  requestCheck,
  updateCard,
} from "@cardigan/domain";
import {
  PrecheckMergeConflict,
  RepositoryLockTimeoutError,
} from "@cardigan/git-service";
import {
  CHECK_SUMMARY_LIMIT,
  type CheckExecutor,
  CheckRecovery,
  checkStepFingerprint,
  createMergeCheckLog,
  executorFingerprint,
  GithubDispatchJournal,
  GithubRetryLater,
  type ProjectMergeGate,
} from "@cardigan/host";
import * as mcp from "@cardigan/mcp-server";
import { authenticate, serverTools } from "@cardigan/mcp-server";
import { CheckHandoffs, type Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { value } from "../../../packages/domain/src/commands/test-fixtures.js";
import { AuthorPrechecks } from "./author-prechecks.js";
import { CandidatePushNotStarted, ServerGit } from "./git.js";
import {
  acceptThroughMergeGate,
  type M4Fixture,
  m4Fixture,
  m4Scenario,
} from "./m4-fixtures.js";
import { MergeChecks } from "./merge-checks.js";

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    },
  }).trim();

const fixtures: M4Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

test("retry deadlines survive pending ticks and are released after terminal settlement", async () => {
  const x = await setup();
  await x.queue();
  const retryAt = Date.parse(x.f.clock.now()) + 60000;
  x.git.preparePrecheck.mockRejectedValueOnce(new GithubRetryLater(retryAt));
  const host = new AuthorPrechecks(x.options);
  const deadlines = Reflect.get(host, "retry") as Map<string, number>;
  await (await host.schedule([x.f.project_id])).done;
  expect(deadlines.get(x.check().attempt_id)).toBe(retryAt);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
  x.advance(60000);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("failed");
  await (await host.schedule([x.f.project_id])).done;
  expect(deadlines.size).toBe(0);
  expect(x.run).toHaveBeenCalledTimes(1);
});

test("candidate conflicts retain a structured host reason and baseline without running checks", async () => {
  const x = await setup();
  x.git.preparePrecheck.mockRejectedValue(
    new PrecheckMergeConflict("e".repeat(40)),
  );
  await x.queue();
  const service = new AuthorPrechecks(x.options);
  await (await service.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "environment_failed",
    failure_kind: "candidate_conflict",
    base_sha: "e".repeat(40),
  });
  expect(x.check().candidate_sha).toBeUndefined();
  expect(x.run).not.toHaveBeenCalled();
  await (await service.schedule([x.f.project_id])).done;
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
});
async function setup(shared?: { dataDir: string; project_id: string }) {
  let clockMs = Date.parse("2030-01-01T00:00:00Z");
  const f = m4Fixture({
    ...shared,
    clock: { now: () => new Date(clockMs).toISOString() },
  });
  fixtures.push(f);
  const s = m4Scenario(f);
  f.store.uow.run((tx) => {
    tx.cards.put(f.project_id, { ...s.card, flow_version: 3 });
    tx.assignments.put(f.project_id, {
      ...s.coder,
      branch: "agent/author",
      worktree_path: join(f.dataDir, "worktree"),
    });
    const role = tx.roles.get(f.project_id, {
      role_id: "coder",
      role_version: 1,
    })!;
    tx.roles.put(f.project_id, {
      ...role,
      allowed_tools: [...role.allowed_tools, "request_check"],
    });
  });
  const settings: Extract<ProjectMergeGate, { status: "enabled" }> = {
    status: "enabled",
    checks: [{ name: "test", run: "synthetic-command" }],
    env: { SECRET: "synthetic-secret-value" },
    totalTimeoutMs: 20000,
    executor: {
      name: "ci",
      host: "example.invalid",
      port: 22,
      user: "fixture",
      hostKeyAlias: "fixture",
      identityFile: "/synthetic/id",
      knownHostsFile: "/synthetic/hosts",
      agentRoot: "/synthetic/agent",
      maxConcurrent: 1,
    },
  };
  const configuration = { forProject: () => settings };
  let head = "a".repeat(40);
  const project = {
    project_id: f.project_id,
    source_repo: "fixture",
    base_branch: "main",
  };
  const git = {
    projectOf: () => project,
    checkHead: vi.fn(async () => head),
    preparePrecheck: vi.fn(async () => ({
      candidate_sha: "b".repeat(40),
      base_sha: "c".repeat(40),
      tree_sha: "d".repeat(40),
    })),
    distribute: vi.fn(async () => {}),
  };
  const errors: unknown[] = [];
  const signal = new AbortController();
  const reserve = vi.fn(async () => ({ index: 0, release: vi.fn() }));
  const run = vi.fn(
    async (
      input: Parameters<
        NonNullable<ConstructorParameters<typeof AuthorPrechecks>[0]["run"]>
      >[0],
    ) => {
      input.onReady?.();
      input.onOutput?.(
        "test",
        "FAIL src/example.test.ts > case\n/secret/private/path token=synthetic-secret-value",
      );
      return {
        status: "failed" as const,
        checks: [{ name: "test", status: "failed" as const, exit_code: 1 }],
        cleanup_errors: [],
      };
    },
  );
  const recovery = new CheckRecovery({
    store: f.store,
    clock: f.clock,
    execution: { mode: "local" as const, dataDir: f.dataDir },
    executor: () => settings.executor,
  });
  const options = {
    store: f.store,
    clock: f.clock,
    execution: { mode: "local" as const, dataDir: f.dataDir },
    configuration,
    git,
    signal: signal.signal,
    onError: (e: unknown) => errors.push(e),
    reserve,
    github: () => {
      throw new Error("Unexpected GitHub");
    },
    run,
    recovery,
    // C-773: shutdown handling has its own tests; failures settle at once here.
    shutdownGraceMs: 0,
  };
  const queue = async () => {
    const p = { work_item_id: s.development.id };
    const actor = f.actorFor(s.coder, ["request_check"]);
    const proof = value(
      await prepareCheck(f.state(), actor, p, { head: async () => head }),
    );
    return f.apply(
      (state, a, ports) => requestCheck(state, a, p, proof, ports),
      actor,
    );
  };
  const check = () => prechecks(f.state().events).at(-1)!;
  return {
    f,
    s,
    settings,
    options,
    git,
    run,
    errors,
    queue,
    check,
    reserve,
    advance: (ms = 30000) => {
      clockMs += ms;
    },
    setHead: (value: string) => {
      head = value;
    },
  };
}
test("C-1098: an SSH executor precheck distributes the candidate through the real ServerGit instance and runs the checks", async () => {
  const x = await setup();
  const root = mkdtempSync(join(tmpdir(), "cardigan-c1098-"));
  try {
    const source = join(root, "source"),
      agentRoot = join(root, "ci-agent");
    gitIn(root, "init", "-q", "-b", "main", source);
    writeFileSync(join(source, "README.md"), "fixture\n");
    gitIn(source, "add", "README.md");
    gitIn(source, "commit", "-qm", "init");
    const repository = join(agentRoot, "repos", x.f.project_id);
    gitIn(root, "clone", "-q", "--no-local", source, repository);
    x.f.store.setProjectRepo({
      project_id: x.f.project_id,
      repo_path: source,
      base_branch: "main",
    });
    const ssh = x.settings.executor;
    if (!ssh || ssh.type === "github") throw new Error("SSH executor expected");
    x.settings.executor = { ...ssh, agentRoot };
    const pushed: string[] = [];
    const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
    const real = new ServerGit({
      store: x.f.store,
      dataDir: x.f.dataDir,
      execution: { mode: "local", dataDir: x.f.dataDir },
      receivePack: async (path) => {
        pushed.push(path);
        return `sh -c ${quote(`exec git-receive-pack ${quote(path)}`)} --`;
      },
    });
    // Only HEAD and candidate preparation are stubbed; distribute stays the
    // class method so a detached call loses `this` exactly as in production.
    vi.spyOn(real, "checkHead").mockImplementation(x.git.checkHead);
    vi.spyOn(real, "preparePrecheck").mockImplementation(x.git.preparePrecheck);
    await x.queue();
    await (
      await new AuthorPrechecks({ ...x.options, git: real }).schedule([
        x.f.project_id,
      ])
    ).done;
    expect(x.errors).toEqual([]);
    expect(x.check().summary ?? "").not.toContain("central");
    expect(pushed).toEqual([repository]);
    expect(x.run).toHaveBeenCalledTimes(1);
    expect(x.check()).toMatchObject({ status: "failed" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("author request runs the full configured checks through D1, persists redacted failure, notifies only its owner and never reexecutes a terminal attempt", async () => {
  const x = await setup();
  await x.queue();
  const host = new AuthorPrechecks(x.options);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledTimes(1);
  expect(x.run.mock.calls[0]?.[0].checks).toEqual([
    { name: "test", run: "synthetic-command" },
  ]);
  expect(x.check()).toMatchObject({
    status: "failed",
    head_sha: "a".repeat(40),
    candidate_sha: "b".repeat(40),
  });
  const log = await readFile(
    join(x.f.dataDir, "merge-gate", "logs", x.f.project_id, x.check().log_ref!),
    "utf8",
  );
  expect(log).toContain("src/example.test.ts");
  expect(x.check().summary).toContain("src/example.test.ts > case");
  expect(
    x.f
      .state()
      .timeline.find((t) => t.body.startsWith("作者预检查结束：failed"))?.body,
  ).toContain("src/example.test.ts > case");
  expect(log).not.toContain("synthetic-secret-value");
  expect(log).not.toContain("/secret/private/path");
  expect(
    Number(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n ?? 0,
    ),
  ).toBe(0);
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledTimes(1);
});

test("MCP request, host precheck and MCP delivery share the exact author HEAD gate", async () => {
  const x = await setup();
  x.f.startRun(x.s.coder, {
    path: join(x.f.dataDir, "worktree"),
    branch: "agent/author",
  });
  const token = x.f.store.issueToken({
    project_id: x.f.project_id,
    assignment_id: x.s.coder.id,
    role: {
      role_version: 1,
      allowed_tools: ["request_check", "submit_delivery"],
    },
  });
  const context = {
    store: x.f.store,
    identity: value(authenticate(x.f.store, token.token)),
  };
  const verify = vi.fn(async () => ({ ok: true as const, value: [] }));
  const tools = serverTools({
    projectSettings: () => ({
      merge_gate_enabled: x.settings.status === "enabled",
    }),
    checkHead: () => ({ head: x.git.checkHead }),
    deliveryVerifier: () => ({ verify }),
    clock: x.f.clock,
  });
  const request = tools.find((t) => t.name === "request_check");
  const delivery = tools.find((t) => t.name === "submit_delivery");
  if (!request || !delivery) throw new Error("Missing author tools");
  const input = {
    idempotency_key: "delivery-after-precheck",
    work_item_id: x.s.development.id,
    kind: "code",
    summary: "Checked author HEAD",
    subject: { kind: "git_head", value: "a".repeat(40) },
    requested_verifiers: [x.s.codeReview.id],
  };
  const denied = { code: "illegal_transition", message: "请先 request_check" };
  const deliver = () => delivery.handler(input, context);
  await expect(deliver()).rejects.toEqual(denied);
  const queue = (key: string) =>
    request.handler(
      {
        idempotency_key: key,
        work_item_id: x.s.development.id,
      },
      context,
    );
  await queue("failed-precheck");
  await expect(deliver()).rejects.toEqual(denied);
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("failed");
  await expect(deliver()).rejects.toEqual(denied);
  x.options.run = vi.fn(async (input) => {
    input.onReady?.();
    expect(x.check().status).toBe("running");
    await expect(deliver()).rejects.toEqual(denied);
    return {
      status: "passed",
      checks: [{ name: "test", status: "passed", exit_code: 0 }],
      cleanup_errors: [],
    };
  });
  await queue("passed-precheck");
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "passed",
    head_sha: input.subject.value,
  });
  expect(verify).not.toHaveBeenCalled();
  await expect(
    delivery.handler(
      {
        ...input,
        subject: { kind: "git_head", value: x.check().candidate_sha },
      },
      context,
    ),
  ).rejects.toEqual(denied);
  // A later baseline does not invalidate the completed author-HEAD check.
  x.f.store.uow.run((tx) => {
    const assignment = tx.assignments.get(x.f.project_id, x.s.coder.id);
    if (!assignment) throw new Error("Missing producer");
    tx.assignments.put(x.f.project_id, {
      ...assignment,
      base_sha: "e".repeat(40),
    });
  });
  expect(await deliver()).toMatchObject({ subject: input.subject });
  expect(verify).toHaveBeenCalledTimes(1);
  expect(x.f.state().deliveries).toHaveLength(1);
  expect(
    x.f.state().events.some((e) => e.type === "merge_check_finished"),
  ).toBe(false);
  expect(x.errors).toEqual([]);
});
test.each(["head", "release"])(
  "%s changes while running invalidate late success",
  async (change) => {
    const x = await setup();
    await x.queue();
    x.options.run = vi.fn(async (input) => {
      input.onReady?.();
      if (change === "head") x.setHead("e".repeat(40));
      else
        x.f.store.uow.run((tx) =>
          tx.assignments.put(x.f.project_id, {
            ...tx.assignments.get(x.f.project_id, x.s.coder.id)!,
            status: "released",
          }),
        );
      return {
        status: "passed" as const,
        checks: [{ name: "test", status: "passed" as const, exit_code: 0 }],
        cleanup_errors: [],
      };
    });
    await (await new AuthorPrechecks(x.options).schedule([x.f.project_id]))
      .done;
    expect(x.check().status).toBe("interrupted");
  },
);
test("the durable project fence blocks new work, clearing it resumes the original queued attempt", async () => {
  const x = await setup();
  await x.queue();
  const fences = new CheckHandoffs(x.f.store, "test-controller");
  const row = fences.begin(x.f.project_id, "ci", "binding");
  const host = new AuthorPrechecks(x.options);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).not.toHaveBeenCalled();
  expect(x.check().status).toBe("queued");
  fences.resume(x.f.project_id, "ci", row.generation, "exited");
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledTimes(1);
});
test("log finish failure persists one explicit terminal, releases capacity, and only an explicit new author request runs again", async () => {
  const x = await setup();
  await x.queue();
  const host = new AuthorPrechecks({
    ...x.options,
    createLog: async (input) => {
      const log = await createMergeCheckLog(input);
      return {
        ...log,
        finish: async (result) => {
          await log.finish(result);
          throw new Error("synthetic log finish failure");
        },
      };
    },
  });
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("environment_failed");
  expect(x.errors).toHaveLength(1);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledTimes(1);
  expect(
    Number(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n ?? 0,
    ),
  ).toBe(0);
  await x.queue();
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledTimes(2);
});
test("old HEAD is refused before execution and a Git failure preserves a safe failure stage", async () => {
  const x = await setup();
  await x.queue();
  x.setHead("e".repeat(40));
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("interrupted");
  expect(x.run).not.toHaveBeenCalled();
  await x.queue();
  x.git.preparePrecheck.mockRejectedValue(
    new Error("private /credential/path token=secret"),
  );
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "environment_failed",
    summary: expect.stringContaining("准备候选"),
  });
  expect(JSON.stringify(x.errors)).not.toContain("credential");
});
test("the merge scheduler starts executable merges before author work and does not preempt running author work", async () => {
  const x = await setup();
  await x.queue();
  const merge = m4Scenario(x.f);
  await acceptThroughMergeGate(x.f, merge, "e".repeat(40));
  const order: string[] = [];
  const git = {
    ...x.git,
    sync: async () => "up_to_date" as const,
    baseline: async () => "c".repeat(40),
    prepare: async () => ({
      status: "candidate" as const,
      candidate_sha: "f".repeat(40),
      tree_sha: "d".repeat(40),
      previous_sha: "c".repeat(40),
    }),
    merge: async () => {
      throw new Error("No legacy merge");
    },
    publish: async () => ({ status: "stale" as const }),
    changedPaths: async () => [],
    readWorkspace: async () => [],
  };
  const executor: CheckExecutor = {
    dispatch: async (r) => {
      order.push(r.kind);
      r.onReady?.();
      return { id: r.kind };
    },
    poll: async () => ({
      status: "passed",
      checks: [{ name: "test", status: "passed", exit_code: 0 }],
      cleanup_errors: [],
    }),
    cancel: async () => {},
    fetchFailureLog: async () => undefined,
  };
  const controller = new MergeChecks({
    store: x.f.store,
    clock: x.f.clock,
    execution: x.options.execution,
    configuration: x.options.configuration,
    git,
    checkExecutor: executor,
    onError: (e) => x.errors.push(e),
    sweep: async () => {},
    recover: async () => ({ status: "cleaned", processes: [] }),
  });
  await controller.tick([x.f.project_id]);
  await controller.tick([x.f.project_id]);
  expect(order).toEqual(["merge_check", "precheck"]);
  expect(x.check().status).toBe("passed");
});

async function setupGithubPrechecks(parallel = false) {
  const x = await setup();
  await x.queue();
  const { GITHUB_CHECK_NAMES, GITHUB_WORKFLOW_STEPS, githubCheckRunName } =
    await import("@cardigan/host");
  const config = {
    name: "github",
    type: "github" as const,
    repo: "fixture/project",
    workflow: ".github/workflows/check.yml",
    appId: 1,
    installationId: 2,
    privateKeyFile: "/synthetic/app.pem",
    botLogin: "fixture[bot]",
    maxConcurrent: parallel ? 2 : 1,
    scopedChecks: true,
  };
  x.settings.executor = config;
  x.settings.checks = GITHUB_CHECK_NAMES.map((name) => ({
    name,
    run: "synthetic",
  }));
  const merge = parallel ? m4Scenario(x.f) : undefined;
  if (merge) await acceptThroughMergeGate(x.f, merge, "e".repeat(40));
  const dispatched = new Map<number, Readonly<Record<string, string>>>();
  const remote = { complete: false, started: false };
  const created = new Map<number, string>();
  const run = (id = 123) => ({
    id,
    run_attempt: 1,
    path: config.workflow,
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: "a".repeat(40),
    actor: { login: config.botLogin },
    display_title:
      remote.started || remote.complete
        ? githubCheckRunName(dispatched.get(id)!)
        : "Cardigan check",
    html_url: `https://github.com/fixture/project/actions/runs/${id}`,
    created_at: created.get(id)!,
    status: remote.complete
      ? "completed"
      : remote.started
        ? "in_progress"
        : "queued",
    conclusion: remote.complete ? "success" : null,
  });
  const client = {
    token: vi.fn(async () => "ghs_synthetic"),
    dispatch: vi.fn(
      async (_ref: string, p: Readonly<Record<string, string>>) => {
        const id =
          p.kind === "merge_check" ? 124 : dispatched.has(123) ? 125 : 123;
        dispatched.set(id, p);
        created.set(id, x.f.clock.now());
        return id;
      },
    ),
    run: vi.fn(async (id: number) => run(id)),
    runs: vi.fn(async () => []),
    pollRuns: vi.fn(async () => ({
      unchanged: false,
      runs: [...dispatched.keys()].map((id) => run(id)),
      etag: "fixture",
    })),
    jobs: vi.fn(async (id: number) => [
      {
        id: 456,
        run_id: id,
        run_attempt: 1,
        head_sha: "a".repeat(40),
        name: "check",
        status: "completed",
        conclusion: "success",
        steps: GITHUB_WORKFLOW_STEPS.map((name, i) => ({
          name,
          number: i + 1,
          status: "completed",
          conclusion: "success",
        })),
      },
    ]),
    cancel: vi.fn(async () => {}),
    jobLog: vi.fn(async () => ""),
  };
  const git = {
    ...x.git,
    projectOf: (project_id: typeof x.f.project_id) => ({
      ...x.git.projectOf(),
      project_id,
    }),
    checkHead: vi.fn(async (_project: typeof x.f.project_id) =>
      x.git.checkHead(),
    ),
    sync: async () => "up_to_date" as const,
    baseline: async () => "c".repeat(40),
    prepare: async () => ({
      status: "candidate" as const,
      candidate_sha: "f".repeat(40),
      tree_sha: "d".repeat(40),
      previous_sha: "c".repeat(40),
    }),
    publish: async () => ({ status: "stale" as const }),
    changedPaths: async () => [],
    readWorkspace: async () => [],
    merge: async () => {
      throw new Error("No merge");
    },
    pushCheckCandidate: vi.fn(async function (this: { sync: unknown }) {
      expect(this.sync).toBe(git.sync);
      return { status: "pushed" as const };
    }),
    async isBaselineAncestor(this: { sync: unknown }) {
      expect(this.sync).toBe(git.sync);
      return true;
    },
  };
  const options = {
    store: x.f.store,
    clock: x.f.clock,
    execution: x.options.execution,
    configuration: x.options.configuration,
    git,
    githubClient: () => client as never,
    onError: (e: unknown) => x.errors.push(e),
  };
  return { x, merge, remote, git, dispatched, options, client };
}

test.each([false, true])(
  "GitHub prechecks bind, resume and finish alongside a merge check (parallel=%s)",
  async (parallel) => {
    const { x, merge, remote, git, dispatched, options, client } =
      await setupGithubPrechecks(parallel);
    const first = new MergeChecks(options);
    if (!parallel) {
      git.pushCheckCandidate.mockRejectedValueOnce(
        new CandidatePushNotStarted(1),
      );
      await (await first.schedule([x.f.project_id])).done;
      expect(x.check().status).toBe("queued");
      expect(client.dispatch).not.toHaveBeenCalled();
    }
    const scheduled = await first.schedule([x.f.project_id]);
    if (parallel) {
      await vi.waitFor(() => expect(dispatched.has(124)).toBe(true));
      await first.schedule([x.f.project_id]);
    }
    await vi.waitFor(() => expect(x.check().status).toBe("running"));
    const inputs = dispatched.get(123)!;
    expect(inputs.kind).toBe("precheck");
    expect(inputs.scope).toBe("full");
    if (parallel) {
      expect(new GithubDispatchJournal(x.f.store).unfinished()).toHaveLength(2);
      expect(dispatched.get(124)?.kind).toBe("merge_check");
    }
    // A bound remote run retains its journal slot while allowing host deployment.
    const { acquireDeploymentCapacity } = await import("@cardigan/host");
    const deploy = acquireDeploymentCapacity(x.f.store);
    expect(deploy).toBeTypeOf("function");
    deploy?.();
    expect(inputs.delivery).toBe(x.s.coder.id);
    x.advance(70 * 60_000);
    // REST maintenance now runs alongside scheduling. Join this pass before
    // advancing the synthetic provider clock or asserting its progress event.
    await (await first.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("running");
    const progressFor = () =>
      x.f.store.uow
        .read((tx) => tx.events.listAfter(x.f.project_id, x.s.card.id, 0))
        .filter((event) => event.type === "github_check_progress");
    expect(progressFor().at(-1)?.payload).toMatchObject({
      summary: "等待 GitHub 启动 · 已等 70 分钟",
    });
    expect(
      new Set(
        progressFor().map(
          (event) => (event.payload as { entry: string }).entry,
        ),
      ).size,
    ).toBe(1);
    const visibleProgress = x.f.store.uow
      .read((tx) => tx.timeline.list(x.f.project_id))
      .filter(
        (entry) =>
          entry.card_id === x.s.card.id &&
          entry.body.includes("等待 GitHub 启动"),
      );
    expect(visibleProgress).toHaveLength(1);
    expect(visibleProgress[0]?.body).toContain(
      "等待 GitHub 启动 · 已等 70 分钟",
    );
    if (merge) {
      const progress = x.f.store.uow
        .read((tx) => tx.events.listAfter(x.f.project_id, merge.card.id, 0))
        .filter((event) => event.type === "github_check_progress");
      expect(progress.at(-1)?.payload).toMatchObject({
        summary: "等待 GitHub 启动 · 已等 70 分钟",
      });
    }
    remote.started = true;
    x.advance();
    await (await first.schedule([x.f.project_id])).done;
    expect(progressFor().at(-1)?.payload).toMatchObject({
      summary: "GitHub 检查执行中",
    });
    if (parallel) {
      remote.complete = true;
      x.advance();
      await first.schedule([x.f.project_id]);
      await first.idle();
      expect(x.check().status).toBe("passed");
      expect(new GithubDispatchJournal(x.f.store).unfinished()).toEqual([]);
      expect(x.errors).toEqual([]);
      first.stop();
      return;
    }
    first.stop();
    await scheduled.done;
    await first.idle();
    expect(x.check().status).toBe("running");
    const resumed = new MergeChecks(options);
    // C-773: bound remote work re-attaches without a pre-dispatch HEAD read;
    // a busy repository only delays the proof of its result.
    git.checkHead.mockRejectedValueOnce(new RepositoryLockTimeoutError(1));
    const next = await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.run.mock.calls.length).toBeGreaterThan(1),
    );
    expect(x.check()).toMatchObject({
      status: "running",
      external_run: { run_id: 123 },
    });
    remote.complete = true;
    x.advance();
    await resumed.schedule([x.f.project_id]);
    await next.done;
    await (await resumed.schedule([x.f.project_id])).done;
    expect(x.check()).toMatchObject({
      status: "passed",
      external_run: { run_id: 123, run_attempt: 1 },
    });
    expect(client.dispatch).toHaveBeenCalledTimes(parallel ? 2 : 1);
    expect(git.pushCheckCandidate).toHaveBeenCalledTimes(2);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(x.run).not.toHaveBeenCalled();
    expect(x.errors).toEqual([]);
    resumed.stop();
  },
);

test("a GitHub push that never started yields the only slot to another project and reacquires it before retry", async () => {
  const { x, git, options, client, remote } = await setupGithubPrechecks();
  const peer = await setup({ dataDir: x.f.dataDir, project_id: "p-other" });
  const a = x.f.project_id,
    b = peer.f.project_id;
  const attempt = x.check().attempt_id;
  const first = new MergeChecks(options);
  git.pushCheckCandidate.mockRejectedValueOnce(new CandidatePushNotStarted(1));
  await (await first.schedule([a])).done;
  first.stop();
  await first.idle();
  expect(client.dispatch).not.toHaveBeenCalled();
  const journal = new GithubDispatchJournal(peer.f.store);
  expect(journal.unfinished()).toMatchObject([
    { attempt, phase: "reserved", admission_suspended: true },
  ]);
  expect(journal.admitted()).toEqual([]);

  const resumed = new MergeChecks({ ...options, store: peer.f.store });
  await peer.queue();
  let busy = true;
  git.checkHead.mockImplementation(async (project) => {
    if (busy && project === a) throw new RepositoryLockTimeoutError(1);
    return x.git.checkHead();
  });
  try {
    const scheduled = await resumed.schedule([a, b]);
    await vi.waitFor(() => expect(peer.check().status).toBe("running"));
    expect(journal.admitted().map((i) => i.project)).toEqual([b]);
    busy = false;
    await (await resumed.schedule([a])).done;
    expect(x.check()).toMatchObject({ attempt_id: attempt, status: "queued" });
    expect(client.dispatch).toHaveBeenCalledTimes(1);
    remote.complete = true;
    x.advance();
    await resumed.schedule([b]);
    await scheduled.done;
    expect(peer.check().status).toBe("passed");
    const retry = await resumed.schedule([a]);
    await vi.waitFor(() => expect(x.check().status).toBe("running"));
    x.advance();
    await resumed.schedule([a]);
    await retry.done;
    expect(x.check()).toMatchObject({ attempt_id: attempt, status: "passed" });
    expect(
      client.dispatch.mock.calls.map(([, inputs]) => inputs.attempt),
    ).toEqual([peer.check().attempt_id, attempt]);
    expect(journal.admitted()).toEqual([]);
  } finally {
    resumed.stop();
    await resumed.idle();
  }
});

test("two control processes cannot execute the same queued attempt even when the target has multiple free slots", async () => {
  const x = await setup();
  await x.queue();
  if (!x.settings.executor) throw new Error("Missing target");
  x.settings.executor = { ...x.settings.executor, maxConcurrent: 2 };
  const first = new AuthorPrechecks(x.options),
    second = new AuthorPrechecks(x.options);
  const batches = await Promise.all([
    first.schedule([x.f.project_id]),
    second.schedule([x.f.project_id]),
  ]);
  await Promise.all(batches.map((b) => b.done));
  expect(x.run).toHaveBeenCalledTimes(1);
  expect(x.check().status).toBe("failed");
  expect(x.errors).toEqual([]);
});

test("a later merge waits for a running precheck's execution and cleanup, then takes the shared slot first", async () => {
  const x = await setup();
  await x.queue();
  let finish!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const order: string[] = [];
  const git = {
    ...x.git,
    sync: async () => "up_to_date" as const,
    baseline: async () => "c".repeat(40),
    prepare: async () => ({
      status: "candidate" as const,
      candidate_sha: "f".repeat(40),
      tree_sha: "d".repeat(40),
      previous_sha: "c".repeat(40),
    }),
    merge: async () => {
      throw new Error("No legacy merge");
    },
    publish: async () => ({ status: "stale" as const }),
    changedPaths: async () => [],
    readWorkspace: async () => [],
  };
  const executor: CheckExecutor = {
    dispatch: async (r) => {
      order.push(r.kind);
      r.onReady?.();
      return { id: r.kind };
    },
    poll: async (h) => {
      if (h.id === "precheck") await cleanup;
      return {
        status: "passed",
        checks: [{ name: "test", status: "passed", exit_code: 0 }],
        cleanup_errors: [],
      };
    },
    cancel: vi.fn(async () => {}),
    fetchFailureLog: async () => undefined,
  };
  const host = new MergeChecks({
    store: x.f.store,
    clock: x.f.clock,
    execution: x.options.execution,
    configuration: x.options.configuration,
    git,
    checkExecutor: executor,
    onError: (e) => x.errors.push(e),
    sweep: async () => {},
  });
  let first = await host.schedule([x.f.project_id]);
  await vi.waitFor(async () => {
    if (x.check().status === "queued")
      first = await host.schedule([x.f.project_id]);
    expect(x.check().status).toBe("running");
  });
  const merge = m4Scenario(x.f);
  await acceptThroughMergeGate(x.f, merge, "e".repeat(40));
  const later = await host.schedule([x.f.project_id]);
  await vi.waitFor(() =>
    expect(
      x.f
        .state()
        .events.some(
          (e) => e.type === "merge_check_queued" && e.card_id === merge.card.id,
        ),
    ).toBe(true),
  );
  expect(order).toEqual(["precheck"]);
  expect(executor.cancel).not.toHaveBeenCalled();
  finish();
  await first.done;
  await later.done;
  expect(order).toEqual(["precheck", "merge_check"]);
  expect(x.check().status).toBe("passed");
  host.stop();
});

test.each(["EACCES", "ENOSPC"])(
  "candidate %s retains its safe category without leaking error context and remains terminal across ticks",
  async (code) => {
    const x = await setup();
    await x.queue();
    x.git.preparePrecheck.mockRejectedValue(
      Object.assign(
        new Error(
          "synthetic failure /private/candidate token=synthetic-secret-value\nraw second line",
        ),
        {
          code,
          cause: new Error("private cause /private/cause"),
        },
      ),
    );
    const host = new AuthorPrechecks(x.options);
    await (await host.schedule([x.f.project_id])).done;
    await (await host.schedule([x.f.project_id])).done;
    expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
    expect(x.run).not.toHaveBeenCalled();
    expect(x.check()).toMatchObject({
      status: "environment_failed",
      summary: expect.stringContaining(`[${code}]`),
    });
    expect(x.check().summary).toContain("准备候选");
    expect(x.errors).toHaveLength(1);
    const reported = x.errors[0] as Error;
    expect(reported.message).toContain(`[${code}]`);
    expect(reported.stack).toBe(reported.message);
    expect(reported.cause).toBeUndefined();
    const publicText = `${x.check().summary}\n${reported.stack}`;
    for (const secret of [
      "/private/candidate",
      "synthetic-secret-value",
      "raw second line",
      "private cause",
    ])
      expect(publicText).not.toContain(secret);
    expect(x.reserve.mock.results[0]?.value).toBeDefined();
    const lease = await x.reserve.mock.results[0]!.value;
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(
      Number(
        x.f.store.database
          .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
          .get()?.n ?? 0,
      ),
    ).toBe(0);
  },
);

test("dispatch failure plus log finish failure reports both safe diagnostics once and persists one terminal result", async () => {
  const x = await setup();
  await x.queue();
  const dispatch = vi.fn(async () => {
    throw Object.assign(
      new Error(
        "dispatch /private/dispatch token=synthetic-secret-value " +
          "界".repeat(CHECK_SUMMARY_LIMIT),
      ),
      { code: "ECONNREFUSED" },
    );
  });
  const executor: CheckExecutor = {
    dispatch,
    poll: vi.fn(),
    cancel: vi.fn(),
    fetchFailureLog: vi.fn(),
  };
  const finish = vi.fn(async () => {
    throw Object.assign(
      new Error(
        "log /private/log secret=synthetic-secret-value " +
          "界".repeat(CHECK_SUMMARY_LIMIT),
      ),
      { code: "ENOSPC" },
    );
  });
  const host = new AuthorPrechecks({
    ...x.options,
    executor,
    createLog: async (input) => ({
      ...(await createMergeCheckLog(input)),
      finish,
    }),
  });
  await (await host.schedule([x.f.project_id])).done;
  await (await host.schedule([x.f.project_id])).done;
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(x.check().status).toBe("environment_failed");
  expect(Buffer.byteLength(x.check().summary ?? "")).toBeLessThanOrEqual(
    CHECK_SUMMARY_LIMIT,
  );
  expect(x.check().summary).not.toContain("�");
  expect(x.check().summary).toContain("执行检查");
  expect(x.check().summary).toContain("[ECONNREFUSED]");
  expect(x.check().summary).toContain("保存日志");
  expect(x.check().summary).toContain("[ENOSPC]");
  expect(x.errors).toHaveLength(2);
  expect((x.errors[0] as Error).message).toContain("[ECONNREFUSED]");
  expect((x.errors[1] as Error).message).toContain("[ENOSPC]");
  for (const error of x.errors as Error[]) {
    expect(error.stack).toBe(error.message);
    expect(error.cause).toBeUndefined();
  }
  const projected = JSON.stringify({
    summary: x.check().summary,
    errors: (x.errors as Error[]).map((e) => ({
      message: e.message,
      stack: e.stack,
    })),
  });
  for (const secret of [
    "/private/dispatch",
    "/private/log",
    "synthetic-secret-value",
  ])
    expect(projected).not.toContain(secret);
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_finished"),
  ).toHaveLength(1);
  expect(
    (await x.reserve.mock.results[0]!.value).release,
  ).toHaveBeenCalledTimes(1);
  expect(
    Number(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n ?? 0,
    ),
  ).toBe(0);
});

const unusualPathErrors = [
  "fatal: '/' is outside repository",
  'rsync: change_dir "/" failed',
  "at /<anonymous>",
  String.raw`failed at C:\"`,
];
test.each(
  unusualPathErrors.flatMap((message) =>
    ["prepare", "dispatch", "double"].map((stage) => ({ message, stage })),
  ),
)(
  "path-shaped $stage error $message reaches one terminal across three ticks and releases the author mutex",
  async ({ message, stage }) => {
    const x = await setup();
    await x.queue();
    const error = Object.assign(new Error(message), { code: "EACCES" });
    const dispatch = vi.fn(async () => {
      throw error;
    });
    const finish = vi.fn();
    if (stage === "prepare") x.git.preparePrecheck.mockRejectedValue(error);
    const host = new AuthorPrechecks({
      ...x.options,
      ...(stage !== "prepare"
        ? {
            executor: {
              dispatch,
              poll: vi.fn(),
              cancel: vi.fn(),
              fetchFailureLog: vi.fn(),
            },
          }
        : {}),
      createLog: async (input) => {
        const log = await createMergeCheckLog(input);
        finish.mockImplementation(async (result) => {
          await log.finish(result);
          if (stage === "double")
            throw Object.assign(new Error(message), { code: "ENOSPC" });
          return {
            ...result,
            summary: "failed",
            log_ref: `${input.attempt}.log`,
          };
        });
        return { ...log, finish };
      },
    });
    for (let tick = 0; tick < 3; tick++)
      await (await host.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("environment_failed");
    expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(stage === "prepare" ? 0 : 1);
    expect(finish).toHaveBeenCalledTimes(stage === "prepare" ? 0 : 1);
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toHaveLength(1);
    expect(x.check().summary).toContain("[EACCES]");
    if (stage === "double") expect(x.check().summary).toContain("[ENOSPC]");
    expect(
      (await x.reserve.mock.results[0]!.value).release,
    ).toHaveBeenCalledTimes(1);
    expect(
      Number(
        x.f.store.database
          .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
          .get()?.n ?? 0,
      ),
    ).toBe(0);
    expect(x.check().summary).not.toContain(message);
    const prior = x.check().attempt_id;
    await x.queue();
    expect(x.check().status).toBe("queued");
    expect(x.check().attempt_id).not.toBe(prior);
  },
);

test("a refused failure projection falls back to a fixed domain-validated terminal without repeating execution or log finish", async () => {
  const x = await setup();
  await x.queue();
  x.git.preparePrecheck.mockRejectedValue(
    new Error("synthetic candidate failure"),
  );
  const host = new AuthorPrechecks(x.options);
  const target = host as unknown as {
    update(
      project: typeof x.f.project_id,
      check: ReturnType<typeof x.check>,
    ): void;
  };
  const update = target.update.bind(host);
  let rejected = false;
  const writes = vi
    .spyOn(target, "update")
    .mockImplementation((project, check) => {
      if (check.status === "environment_failed" && !rejected) {
        rejected = true;
        update(project, { ...check, summary: "at /<anonymous>" });
      } else update(project, check);
    });
  for (let tick = 0; tick < 3; tick++)
    await (await host.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "environment_failed",
    summary: expect.stringContaining("固定"),
  });
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_finished"),
  ).toHaveLength(1);
  expect(writes).toHaveBeenCalledTimes(2);
  expect((x.errors as Error[]).map((e) => e.message).join("\n")).toContain(
    "固定安全摘要",
  );
  await x.queue();
  expect(x.check().status).toBe("queued");
});

test("when terminal and fixed fallback writes fail, a durable settlement intent fences execution across ticks and controller restart", async () => {
  const x = await setup();
  await x.queue();
  x.git.preparePrecheck.mockRejectedValue(
    new Error("synthetic candidate failure"),
  );
  const host = new AuthorPrechecks(x.options);
  const target = host as unknown as {
    update(
      project: typeof x.f.project_id,
      check: ReturnType<typeof x.check>,
    ): void;
  };
  const update = target.update.bind(host);
  vi.spyOn(target, "update").mockImplementation((project, check) => {
    if (check.status === "environment_failed")
      throw new Error("synthetic terminal storage failure");
    update(project, check);
  });
  for (let tick = 0; tick < 3; tick++)
    await (await host.schedule([x.f.project_id])).done;
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
  expect(x.reserve).toHaveBeenCalledTimes(1);
  expect(x.check().status).toBe("queued");
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_settlement_pending"),
  ).toHaveLength(1);
  expect((x.errors as Error[]).map((e) => e.message).join("\n")).toContain(
    "后续仅补记终态",
  );
  expect(
    Number(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n ?? 0,
    ),
  ).toBe(0);
  const restarted = new AuthorPrechecks(x.options);
  await (await restarted.schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("environment_failed");
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_finished"),
  ).toHaveLength(1);
  await x.queue();
  expect(x.check().status).toBe("queued");
});

function withReadFault(store: Store, beforeRead: () => void): Store {
  const uow = store.uow;
  const read: typeof uow.read = (operation) => {
    beforeRead();
    return uow.read(operation);
  };
  return new Proxy(store, {
    get(target, property) {
      return property === "uow"
        ? { ...uow, read }
        : Reflect.get(target, property, target);
    },
  });
}

test.each(
  ["once", "after every execution"].flatMap((mode) =>
    ["prepare", "dispatch"].map((stage) => ({ mode, stage })),
  ),
)(
  "an owner read fault $mode after $stage never repeats execution",
  async ({ mode, stage }) => {
    const x = await setup();
    await x.queue();
    let armed = false;
    let readFaults = 0;
    const store = withReadFault(x.f.store, () => {
      if (!armed) return;
      armed = false;
      readFaults++;
      throw new Error("synthetic SQLITE_BUSY");
    });
    const fail = async () => {
      armed = mode !== "once" || readFaults === 0;
      throw new Error("synthetic candidate failure");
    };
    if (stage === "prepare") x.git.preparePrecheck.mockImplementation(fail);
    const dispatch = vi.fn(fail);
    const finish = vi.fn();
    const host = new AuthorPrechecks({
      ...x.options,
      store,
      executor: {
        dispatch,
        poll: vi.fn(),
        cancel: vi.fn(),
        fetchFailureLog: vi.fn(),
      },
      createLog: async (input) => {
        const log = await createMergeCheckLog(input);
        finish.mockImplementation(log.finish);
        return { ...log, finish };
      },
    });
    for (let tick = 0; tick < 3; tick++)
      await (await host.schedule([x.f.project_id])).done;
    expect(readFaults).toBe(1);
    expect(x.git.checkHead).toHaveBeenCalledTimes(1);
    expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
    expect(x.run).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(stage === "prepare" ? 0 : 1);
    expect(finish).toHaveBeenCalledTimes(stage === "prepare" ? 0 : 1);
    expect(x.reserve).toHaveBeenCalledTimes(1);
    expect(
      (await x.reserve.mock.results[0]?.value)?.release,
    ).toHaveBeenCalledTimes(1);
    expect(x.check().status).toBe("environment_failed");
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toHaveLength(1);
    expect(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n,
    ).toBe(0);
    await x.queue();
    expect(x.check().status).toBe("queued");
  },
);

test("unreadable settlement state persists an intent before any read and a new controller only settles the attempt", async () => {
  const x = await setup();
  await x.queue();
  let unreadable = false;
  let allowOneRead = false;
  let readFaults = 0;
  const store = withReadFault(x.f.store, () => {
    if (allowOneRead) {
      allowOneRead = false;
      return;
    }
    if (!unreadable) return;
    readFaults++;
    throw new Error("synthetic SQLITE_BUSY");
  });
  x.git.preparePrecheck.mockImplementation(async () => {
    unreadable = true;
    throw new Error("synthetic candidate failure");
  });
  const host = new AuthorPrechecks({ ...x.options, store });
  await (await host.schedule([x.f.project_id])).done;
  expect(readFaults).toBeGreaterThan(0);
  expect(x.check().status).toBe("queued");
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_settlement_pending"),
  ).toHaveLength(1);
  expect((x.errors as Error[]).map((e) => e.message).join("\n")).toContain(
    "收尾状态暂不可读",
  );
  expect(
    (await x.reserve.mock.results[0]?.value)?.release,
  ).toHaveBeenCalledTimes(1);
  expect(
    x.f.store.database
      .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
      .get()?.n,
  ).toBe(0);
  // Let each tick list the queue; settlement state remains unreadable.
  for (let tick = 0; tick < 3; tick++) {
    allowOneRead = true;
    await (await host.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("queued");
  }
  expect(readFaults).toBeGreaterThanOrEqual(5);
  unreadable = false;
  const restarted = new AuthorPrechecks({ ...x.options, store });
  for (let tick = 0; tick < 3; tick++)
    await (await restarted.schedule([x.f.project_id])).done;
  expect(x.git.checkHead).toHaveBeenCalledTimes(1);
  expect(x.git.preparePrecheck).toHaveBeenCalledTimes(1);
  expect(x.reserve).toHaveBeenCalledTimes(1);
  expect(x.run).not.toHaveBeenCalled();
  expect(x.check().status).toBe("environment_failed");
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_finished"),
  ).toHaveLength(1);
  await x.queue();
  expect(x.check().status).toBe("queued");
});

test("card hold defers author checks across restart and asynchronous distribution, preserving the queued attempt", async () => {
  const x = await setup();
  const queued = await x.queue();
  const hold = { reason: "wait", resume_condition: "ready" };
  const set = (value: typeof hold | null) =>
    x.f.apply((s, a, p) =>
      updateCard(s, a, { card_id: x.s.card.id, hold: value }, p),
    );
  set(hold);
  const loads = vi.spyOn(mcp, "loadCommandState");
  try {
    await (await new AuthorPrechecks(x.options).schedule([x.f.project_id]))
      .done;
    // One project queue projection, no full-state reads for settlement or hold.
    expect(loads).toHaveBeenCalledTimes(1);
  } finally {
    loads.mockRestore();
  }
  expect(x.run).not.toHaveBeenCalled();
  expect(x.check().attempt_id).toBe(queued.attempt_id);
  set(null);
  x.git.distribute.mockImplementationOnce(async () => {
    set(hold);
  });
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.run).not.toHaveBeenCalled();
  expect(x.check().status).toBe("queued");
  expect(x.errors).toEqual([]);
  set(null);
  x.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    set(hold);
    return {
      status: "passed",
      checks: [{ name: "test", status: "passed", exit_code: 0 }],
      cleanup_errors: [],
    };
  });
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    attempt_id: queued.attempt_id,
    status: "passed",
  });
  expect(x.f.card().hold).toBeDefined();
});

test("a queued HEAD lock timeout retries the same attempt; a changed HEAD after execution cannot pass", async () => {
  const x = await setup();
  await x.queue();
  const host = new AuthorPrechecks(x.options),
    attempt = x.check().attempt_id;
  x.git.checkHead.mockRejectedValueOnce(new RepositoryLockTimeoutError(1));
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({ attempt_id: attempt, status: "queued" });
  expect(x.run).not.toHaveBeenCalled();
  x.git.checkHead
    .mockResolvedValueOnce(x.check().head_sha)
    .mockRejectedValueOnce(new RepositoryLockTimeoutError(1))
    .mockResolvedValueOnce("e".repeat(40));
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("running");
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledOnce();
  expect(x.git.preparePrecheck).toHaveBeenCalledOnce();
  expect(x.check()).toMatchObject({
    attempt_id: attempt,
    status: "interrupted",
  });
});

test.each([true, false])(
  "a completed SSH result survives restart during HEAD proof (ready=%s) without holding another project's only slot",
  async (ready) => {
    const a = await setup(),
      b = await setup({ dataDir: a.f.dataDir, project_id: "p-second" });
    const requested = await a.queue();
    const bp = b.f.project_id,
      ap = a.f.project_id;
    const checkedHead = a.check().head_sha;
    let busy = false;
    const git = {
      ...a.git,
      projectOf: (project_id: typeof ap) => ({
        ...a.git.projectOf(),
        project_id,
      }),
      checkHead: vi.fn(async (project: typeof ap) => {
        if (busy && project === ap) throw new RepositoryLockTimeoutError(1);
        return checkedHead;
      }),
      changedPaths: vi.fn(),
      readWorkspace: vi.fn(),
      sync: vi.fn(),
      baseline: vi.fn(),
      prepare: vi.fn(),
      publish: vi.fn(),
      merge: vi.fn(),
    };
    const dispatched: string[] = [];
    const executor: CheckExecutor = {
      dispatch: async (r) => {
        dispatched.push(r.project);
        if (ready || r.project === bp) r.onReady?.();
        return { id: r.project };
      },
      poll: async (h) => {
        if (h.id === ap) busy = true;
        return !ready && h.id === ap
          ? { status: "executor_unreachable", checks: [], cleanup_errors: [] }
          : {
              status: "passed",
              checks: [{ name: "test", status: "passed", exit_code: 0 }],
              cleanup_errors: [],
            };
      },
      cancel: vi.fn(),
      fetchFailureLog: async () => undefined,
    };
    const options = {
      ...a.options,
      git,
      checkExecutor: executor,
      sweep: async () => {},
    };
    const first = new MergeChecks(options);
    await first.tick([ap]);
    await first.idle(); // Startup orphan sweep shares the target slot.
    await first.tick([ap]);
    expect(a.check()).toMatchObject({
      attempt_id: requested.attempt_id,
      status: ready ? "running" : "queued",
    });
    expect(a.check().checks).toBeUndefined();
    expect(
      a.f.store.database
        .prepare("SELECT count(*) AS n FROM merge_check_capacity")
        .get()?.n,
    ).toBe(0);
    await b.queue();
    await first.tick([ap, bp]);
    expect(b.check().status).toBe("passed");
    first.stop();
    await first.idle();
    busy = false;
    const resumed = new MergeChecks({ ...options, store: b.f.store });
    await resumed.tick([ap, bp]);
    await resumed.tick([ap]);
    expect(dispatched).toEqual([ap, bp]);
    expect(a.check()).toMatchObject({
      attempt_id: requested.attempt_id,
      status: ready ? "passed" : "executor_unreachable",
      checks: ready ? [{ name: "test", status: "passed", exit_code: 0 }] : [],
    });
    expect(
      a.f.store.database
        .prepare("SELECT count(*) AS n FROM precheck_head_proofs")
        .get()?.n,
    ).toBe(0);
    expect(a.errors).toEqual([]);
    resumed.stop();
  },
);

test("a restored proof cannot pass after its owner changes during the HEAD read", async () => {
  const x = await setup();
  await x.queue();
  const head = x.check().head_sha;
  x.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    return {
      status: "passed",
      checks: [{ name: "test", status: "passed", exit_code: 0 }],
      cleanup_errors: [],
    };
  });
  x.git.checkHead
    .mockResolvedValueOnce(head)
    .mockRejectedValueOnce(new RepositoryLockTimeoutError(1));
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("running");
  x.git.checkHead.mockImplementationOnce(async () => {
    x.f.store.uow.run((tx) =>
      tx.assignments.put(x.f.project_id, { ...x.s.coder, status: "released" }),
    );
    return head;
  });
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledOnce();
  expect(x.check().status).toBe("interrupted");
  expect(x.errors).toEqual([]);
});

test.each([false, true])(
  "a rolled-back terminal write keeps the saved result and requires fresh HEAD proof (head changes=%s)",
  async (changed) => {
    const x = await setup();
    const { attempt_id } = await x.queue();
    const head = x.check().head_sha;
    const checks = [{ name: "test", status: "passed" as const, exit_code: 0 }];
    x.run.mockImplementationOnce(async (input) => {
      input.onReady?.();
      return { status: "passed", checks, cleanup_errors: [] };
    });
    x.git.checkHead
      .mockResolvedValueOnce(head)
      .mockRejectedValueOnce(new RepositoryLockTimeoutError(1));
    const tick = async () => {
      await (await new AuthorPrechecks(x.options).schedule([x.f.project_id]))
        .done;
    };
    await tick();
    const db = x.f.store.database;
    const proof = () =>
      db
        .prepare("SELECT result FROM precheck_head_proofs WHERE attempt_id=?")
        .get(attempt_id)?.result;
    const saved = proof();
    expect(JSON.parse(String(saved))).toMatchObject({
      attempt_id,
      status: "passed",
      checks,
    });
    // Reject just the genuine result; an incorrect second write of environment_failed would succeed.
    db.exec(`CREATE TEMP TRIGGER abort_pass AFTER INSERT ON events
    WHEN NEW.type='precheck_finished' AND json_extract(NEW.doc, '$.payload.status')='passed'
    BEGIN SELECT RAISE(ABORT, 'synthetic write rollback'); END;`);
    await tick();
    expect(x.check().status).toBe("running");
    expect(x.check().checks).toBeUndefined();
    expect(proof()).toBe(saved);
    db.exec("DROP TRIGGER abort_pass");
    if (changed) x.setHead("f".repeat(40));
    await tick();
    expect(x.check()).toMatchObject(
      changed
        ? { attempt_id, status: "interrupted" }
        : { attempt_id, status: "passed", checks },
    );
    expect(x.git.checkHead).toHaveBeenCalledTimes(4);
    expect(x.run).toHaveBeenCalledOnce();
    expect(proof()).toBeUndefined();
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toHaveLength(1);
  },
);

test("a queued author precheck reports the blocking GitHub attempt once across controller restarts", async () => {
  const { x } = await setupGithubPrechecks();
  const journal = new GithubDispatchJournal(x.f.store);
  journal.claim(
    {
      project: x.f.project_id,
      card: x.s.card.id,
      attempt: "old-dispatch",
      executor: "github",
      key: "prior",
      startedAt: x.f.clock.now(),
      phase: "dispatching",
      abandoned: "attempt_finished",
    },
    1,
  );
  for (let i = 0; i < 2; i++)
    await (await new AuthorPrechecks(x.options).schedule([x.f.project_id]))
      .done;
  const waits = x.f.state().events.filter((e) => e.type === "precheck_waiting");
  expect(waits).toHaveLength(1);
  expect(waits[0]?.payload).toMatchObject({
    attempt_id: x.check().attempt_id,
    blocking_attempt: "old-dispatch",
  });
  expect(
    x.f
      .state()
      .timeline.find(
        (e) => e.event_seq === waits[0]?.seq && e.card_id === x.s.card.id,
      )?.body,
  ).toContain("old-dispatch");
  expect(x.check().status).toBe("queued");
  expect(x.reserve).not.toHaveBeenCalled();
});

test("a verified author precheck still records its six passing steps when local log storage is unavailable", async () => {
  const { x, remote, options, client } = await setupGithubPrechecks();
  const fs = (await import("node:fs/promises")).default;
  const gate = new MergeChecks(options);
  const original = fs.rename;
  const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (String(to).endsWith(".log"))
      throw Object.assign(new Error("private storage detail"), { code: "EIO" });
    return original(from, to);
  });
  try {
    const round = await gate.schedule([x.f.project_id]);
    await vi.waitFor(() => expect(x.check().status).toBe("running"));
    remote.complete = true;
    x.advance();
    await gate.schedule([x.f.project_id]);
    await round.done;
    expect(x.check().status).toBe("passed");
    expect(x.check().checks).toHaveLength(6);
    expect(x.check().summary).toContain("EIO");
    expect(x.check().summary).toContain(
      "https://github.com/fixture/project/actions/runs/123",
    );
    expect(client.dispatch).toHaveBeenCalledOnce();
  } finally {
    rename.mockRestore();
    gate.stop();
    await gate.idle();
  }
});
test("C-783: a newer HEAD cancels the running SSH attempt at once, and the new attempt takes its slot", async () => {
  const x = await setup();
  await x.queue();
  const signals: AbortSignal[] = [];
  x.run.mockImplementation(async (input) => {
    input.onReady?.();
    if (signals.push(input.signal!) === 1)
      await new Promise<void>((resolve) =>
        input.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    return {
      status: input.signal?.aborted ? "interrupted" : "passed",
      checks: input.signal?.aborted
        ? []
        : [{ name: "test", status: "passed" as const, exit_code: 0 }],
      cleanup_errors: [],
    } as never;
  });
  const host = new AuthorPrechecks(x.options);
  const first = await host.schedule([x.f.project_id]);
  await vi.waitFor(() => expect(x.check().status).toBe("running"));
  const old = x.check();
  // Same HEAD: refused, the running attempt keeps its execution.
  await expect(x.queue()).rejects.toThrow();
  await (await host.schedule([x.f.project_id])).done;
  expect(signals[0]?.aborted).toBe(false);
  x.setHead("e".repeat(40));
  await x.queue();
  const replaced = prechecks(x.f.state().events).find(
    (c) => c.attempt_id === old.attempt_id,
  );
  expect(replaced).toMatchObject({
    status: "interrupted",
    superseded_by: x.check().attempt_id,
  });
  const next = await host.schedule([x.f.project_id]);
  await first.done;
  expect(signals[0]?.aborted).toBe(true);
  await next.done;
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({ head_sha: "e".repeat(40) });
  await vi.waitFor(() => expect(x.check().status).toBe("passed"));
  expect(x.run).toHaveBeenCalledTimes(2);
  // The replaced attempt never republishes a result over its supersession.
  expect(
    prechecks(x.f.state().events).find((c) => c.attempt_id === old.attempt_id),
  ).toEqual(replaced);
  expect(
    Number(
      x.f.store.database
        .prepare("SELECT COUNT(*) AS n FROM merge_check_capacity")
        .get()?.n ?? 0,
    ),
  ).toBe(0);
  expect(x.errors).toEqual([]);
});
test("C-783: a newer HEAD cancels the bound GitHub run; the new attempt waits for its confirmed end, leaving no orphan run", async () => {
  const { x, remote, dispatched, options, client } =
    await setupGithubPrechecks(false);
  const cancelled = new Set<number>();
  client.cancel.mockImplementation(async (id: number) => {
    cancelled.add(id);
  });
  const view = <T extends { id: number }>(r: T) =>
    cancelled.has(r.id)
      ? { ...r, status: "completed", conclusion: "cancelled" }
      : r;
  const run = client.run.getMockImplementation()!;
  client.run.mockImplementation(async (id: number) => view(await run(id)));
  const poll = client.pollRuns.getMockImplementation()!;
  client.pollRuns.mockImplementation(async () => {
    const page = await poll();
    return { ...page, runs: page.runs.map(view) };
  });
  const host = new MergeChecks(options);
  const first = await host.schedule([x.f.project_id]);
  await vi.waitFor(() => expect(x.check().status).toBe("running"));
  const old = x.check();
  expect(old.external_run).toMatchObject({ run_id: 123 });
  remote.started = true;
  x.setHead("e".repeat(40));
  await x.queue();
  const replacement = x.check();
  expect(replacement).toMatchObject({
    head_sha: "e".repeat(40),
    status: "queued",
  });
  for (let i = 0; i < 20 && !cancelled.has(123); i++) {
    x.advance();
    await (await host.schedule([x.f.project_id])).done;
  }
  expect(client.cancel).toHaveBeenCalledWith(123, expect.anything());
  // The old supervision ends on GitHub's confirmed cancellation, not at completion.
  const settled = () =>
    !new GithubDispatchJournal(x.f.store)
      .unfinished()
      .some((i) => i.attempt === old.attempt_id);
  for (let i = 0; i < 20 && !settled(); i++) {
    x.advance();
    await (await host.schedule([x.f.project_id])).done;
  }
  expect(settled()).toBe(true);
  await first.done;
  expect(dispatched.has(125)).toBe(false);
  // The replacement waits for the cancelled run's confirmed end, then runs.
  let second = await host.schedule([x.f.project_id]);
  await vi.waitFor(async () => {
    if (x.check().status === "queued")
      second = await host.schedule([x.f.project_id]);
    expect(x.check().status).toBe("running");
  });
  expect(dispatched.has(125)).toBe(true);
  expect(
    new GithubDispatchJournal(x.f.store).unfinished().map((i) => i.attempt),
  ).toEqual([replacement.attempt_id]);
  expect(
    prechecks(x.f.state().events).find((c) => c.attempt_id === old.attempt_id),
  ).toMatchObject({
    status: "interrupted",
    superseded_by: replacement.attempt_id,
  });
  remote.complete = true;
  x.advance();
  await host.schedule([x.f.project_id]);
  await second.done;
  await host.idle();
  expect(x.check()).toMatchObject({
    attempt_id: replacement.attempt_id,
    status: "passed",
    external_run: { run_id: 125 },
  });
  expect(new GithubDispatchJournal(x.f.store).unfinished()).toEqual([]);
  expect(client.cancel).not.toHaveBeenCalledWith(125, expect.anything());
  expect(x.errors).toEqual([]);
  host.stop();
});

/**
 * C-773: bind a GitHub author precheck to run 123 in one controller, stop it
 * like a server restart, then build the next controller with every
 * new-dispatch admission gate closed (no precheck slot).
 */
async function boundAfterRestart(remoteState: "completed" | "running") {
  const ctx = await setupGithubPrechecks();
  const { x, remote, options } = ctx;
  const first = new MergeChecks(options);
  const round = await first.schedule([x.f.project_id]);
  await vi.waitFor(() => expect(x.check().status).toBe("running"));
  first.stop();
  await round.done;
  await first.idle();
  expect(x.check()).toMatchObject({
    status: "running",
    external_run: { run_id: 123 },
  });
  remote.started = true;
  if (remoteState === "completed") remote.complete = true;
  const resumed = new MergeChecks(options);
  const reserve = vi.fn(async () => undefined);
  Reflect.set(resumed, "reservePrecheck", reserve);
  const progress = () =>
    x.f.store.uow
      .read((tx) => tx.events.listAfter(x.f.project_id, x.s.card.id, 0))
      .filter((event) => event.type === "github_check_progress")
      .map((event) => (event.payload as { summary: string }).summary);
  return { ...ctx, resumed, reserve, progress };
}
const REATTACHED = "主机已重新接上已绑定的 GitHub 检查，正在核对远端状态";

test.each([false, true])(
  "C-773: after a restart a bound precheck whose GitHub run already finished settles from that run, past every closed admission gate, without a second dispatch (journal finished=%s)",
  async (journalFinished) => {
    const { x, client, git, resumed, reserve, progress } =
      await boundAfterRestart("completed");
    if (journalFinished) {
      // The poller confirmed the remote terminal just before the restart.
      const journal = new GithubDispatchJournal(x.f.store);
      const [intent] = journal.unfinished();
      if (!intent) throw new Error("missing bound intent");
      journal.finish(intent);
      expect(journal.unfinished()).toEqual([]);
    }
    const { acquireDeploymentCapacity } = await import("@cardigan/host");
    // A pending deployment also closes new admission (DeploymentInProgress).
    const deploy = acquireDeploymentCapacity(x.f.store);
    expect(deploy).toBeTypeOf("function");
    const reads = client.run.mock.calls.length;
    try {
      const round = await resumed.schedule([x.f.project_id]);
      await vi.waitFor(() =>
        expect(client.run.mock.calls.length).toBeGreaterThan(reads),
      );
      // Progress is only written for a still-unfinished journal intent.
      if (!journalFinished) expect(progress()).toContain(REATTACHED);
      x.advance();
      await resumed.schedule([x.f.project_id]);
      await round.done;
      expect(x.check()).toMatchObject({
        status: "passed",
        external_run: { run_id: 123, run_attempt: 1 },
      });
      expect(x.check().checks).toHaveLength(6);
      expect(reserve).not.toHaveBeenCalled();
      expect(client.dispatch).toHaveBeenCalledOnce();
      expect(git.pushCheckCandidate).toHaveBeenCalledOnce();
      expect(new GithubDispatchJournal(x.f.store).unfinished()).toEqual([]);
      expect(x.errors).toEqual([]);
    } finally {
      deploy?.();
      resumed.stop();
      await resumed.idle();
    }
  },
);

test("C-773: after a restart a bound precheck whose GitHub run is still going resumes progress and later settles from the same run", async () => {
  const { x, client, remote, resumed, reserve, progress } =
    await boundAfterRestart("running");
  const reads = client.run.mock.calls.length;
  try {
    const round = await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.run.mock.calls.length).toBeGreaterThan(reads),
    );
    x.advance();
    await (await resumed.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("running");
    const seen = progress();
    expect(seen.indexOf(REATTACHED)).toBeGreaterThanOrEqual(0);
    expect(seen.at(-1)).toBe("GitHub 检查执行中");
    // A second pass in the same process neither re-announces nor re-dispatches.
    x.advance();
    await (await resumed.schedule([x.f.project_id])).done;
    expect(progress().filter((s) => s === REATTACHED)).toHaveLength(1);
    remote.complete = true;
    x.advance();
    await resumed.schedule([x.f.project_id]);
    await round.done;
    expect(x.check().status).toBe("passed");
    expect(reserve).not.toHaveBeenCalled();
    expect(client.dispatch).toHaveBeenCalledOnce();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(x.errors).toEqual([]);
  } finally {
    resumed.stop();
    await resumed.idle();
  }
});

test("C-876: a restart that also turns on job_conclusion_authoritative re-attaches the bound precheck instead of failing it as security", async () => {
  const { x, client, remote, resumed, reserve } =
    await boundAfterRestart("running");
  x.settings.executor = {
    ...x.settings.executor,
    jobConclusionAuthoritative: true,
    stepSettleWaitMs: 90_000,
  } as typeof x.settings.executor;
  const reads = client.run.mock.calls.length;
  try {
    const round = await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.run.mock.calls.length).toBeGreaterThan(reads),
    );
    x.advance();
    await (await resumed.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("running");
    remote.complete = true;
    x.advance();
    await resumed.schedule([x.f.project_id]);
    await round.done;
    expect(x.check().status).toBe("passed");
    expect(x.check().summary).not.toContain("security");
    expect(reserve).not.toHaveBeenCalled();
    expect(client.dispatch).toHaveBeenCalledOnce();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(x.errors).toEqual([]);
  } finally {
    resumed.stop();
    await resumed.idle();
  }
});
test("C-773: a queued precheck that never dispatched keeps the existing wait until the stale limit, then ends without any dispatch or run lookup", async () => {
  const { x, options, client } = await setupGithubPrechecks();
  const { defaultPrecheckStaleAfterMs } = await import("./author-prechecks.js");
  const gate = new MergeChecks(options);
  const reserve = vi.fn(async () => undefined);
  Reflect.set(gate, "reservePrecheck", reserve);
  const limit = defaultPrecheckStaleAfterMs(x.settings);
  try {
    for (let i = 0; i < 3; i++) {
      await (await gate.schedule([x.f.project_id])).done;
      x.advance((limit - 60_000) / 3);
    }
    expect(reserve).toHaveBeenCalled();
    expect(x.check().status).toBe("queued");
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toEqual([]);
    x.advance(60_001);
    await (await gate.schedule([x.f.project_id])).done;
    expect(x.check()).toMatchObject({
      status: "interrupted",
      summary: `预检查超过 ${Math.ceil(limit / 60_000)} 分钟仍未收尾，按核对超时结束；尚未开始执行检查；结果未经主机完整核验，不作为通过依据，请重新 request_check`,
    });
    expect(client.dispatch).not.toHaveBeenCalled();
    expect(client.run).not.toHaveBeenCalled();
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_recovery_handled"),
    ).toEqual([]);
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test.each(["abort-first", "failure-first"] as const)(
  "C-773: a restart during the HEAD read leaves the attempt queued instead of an environment failure, and the next controller continues it (%s)",
  async (order) => {
    const x = await setup();
    await x.queue();
    const stopping = new AbortController();
    const { CheckHeadFailure } = await import("@cardigan/domain");
    x.git.checkHead.mockImplementationOnce(async () => {
      if (order === "abort-first") stopping.abort();
      // SIGTERM reaches the Git child too: it dies as a repository failure.
      else setTimeout(() => stopping.abort(), 20);
      throw new CheckHeadFailure("repository_failed");
    });
    const first = new AuthorPrechecks({
      ...x.options,
      signal: stopping.signal,
      shutdownGraceMs: 1_000,
    });
    await (await first.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("queued");
    expect(
      x.f
        .state()
        .events.filter((e) =>
          ["precheck_finished", "precheck_settlement_pending"].includes(e.type),
        ),
    ).toEqual([]);
    expect(x.run).not.toHaveBeenCalled();
    await (await new AuthorPrechecks(x.options).schedule([x.f.project_id]))
      .done;
    // The fixture's executor reports a failing test: it really ran once.
    expect(x.check().status).toBe("failed");
    expect(x.run).toHaveBeenCalledOnce();
  },
);

test("C-773: the same HEAD-read failure without a shutdown is still recorded as an environment failure", async () => {
  const x = await setup();
  await x.queue();
  const { CheckHeadFailure } = await import("@cardigan/domain");
  x.git.checkHead.mockRejectedValueOnce(
    new CheckHeadFailure("repository_failed"),
  );
  await (
    await new AuthorPrechecks({ ...x.options, shutdownGraceMs: 10 }).schedule([
      x.f.project_id,
    ])
  ).done;
  expect(x.check()).toMatchObject({ status: "environment_failed" });
  expect(x.check().summary).toContain("读取分支HEAD");
  expect(x.run).not.toHaveBeenCalled();
});

test("C-773: HEAD-lock timeouts that keep repeating end the queued attempt once they outlast the limit", async () => {
  const x = await setup();
  await x.queue();
  const { DEFAULT_HEAD_LOCK_TIMEOUT_MS } = await import(
    "./author-prechecks.js"
  );
  x.git.checkHead.mockRejectedValue(new RepositoryLockTimeoutError(1));
  const host = new AuthorPrechecks(x.options);
  for (let i = 0; i < 5; i++) {
    await (await host.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("queued");
    x.advance((DEFAULT_HEAD_LOCK_TIMEOUT_MS - 1_000) / 5);
  }
  x.advance(1_000);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "interrupted",
    summary:
      "读取分支HEAD时主机仓库锁持续被占用超过 15 分钟，按超时结束；尚未开始执行检查，请重新 request_check",
  });
  expect(x.git.checkHead).toHaveBeenCalledTimes(6);
  expect(x.run).not.toHaveBeenCalled();
  await (await host.schedule([x.f.project_id])).done;
  expect(x.git.checkHead).toHaveBeenCalledTimes(6);
});

test("C-773: a saved result whose HEAD proof keeps hitting a busy lock ends as unverified, never as its own result", async () => {
  const x = await setup();
  await x.queue();
  const { DEFAULT_HEAD_LOCK_TIMEOUT_MS } = await import(
    "./author-prechecks.js"
  );
  x.git.checkHead
    .mockImplementationOnce(async () => "a".repeat(40))
    .mockRejectedValue(new RepositoryLockTimeoutError(1));
  const host = new AuthorPrechecks(x.options);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.run).toHaveBeenCalledOnce();
  expect(x.check().status).toBe("running");
  x.advance(DEFAULT_HEAD_LOCK_TIMEOUT_MS - 1_000);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check().status).toBe("running");
  x.advance(1_000);
  await (await host.schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "interrupted",
    summary:
      "核对分支HEAD时主机仓库锁持续被占用超过 15 分钟，按超时结束；检查结果未能核验，不作为通过依据，请重新 request_check",
  });
  expect(x.run).toHaveBeenCalledOnce();
  expect(
    x.f.state().events.filter((e) => e.type === "precheck_finished"),
  ).toHaveLength(1);
});

test.each(["completed", "running", "unreadable"] as const)(
  "C-773: a bound precheck still unsettled past the stale limit ends as a timeout naming the GitHub state it verified (%s)",
  async (state) => {
    const { x, client, resumed } = await boundAfterRestart(
      state === "completed" ? "completed" : "running",
    );
    const { acquireMergeCheckCapacity } = await import("@cardigan/host");
    const { defaultPrecheckStaleAfterMs } = await import(
      "./author-prechecks.js"
    );
    // A live capacity owner (another controller) keeps every pass from executing.
    const lease = acquireMergeCheckCapacity(
      x.f.store,
      x.f.project_id,
      x.check().attempt_id,
    );
    if (state === "unreadable")
      client.run.mockRejectedValue(new Error("network"));
    const limit = defaultPrecheckStaleAfterMs(x.settings);
    expect(limit).toBe(3 * 60 * 60_000 + 2 * x.settings.totalTimeoutMs);
    const reads = client.run.mock.calls.length;
    try {
      x.advance(limit - 60_000);
      await (await resumed.schedule([x.f.project_id])).done;
      expect(x.check().status).toBe("running");
      expect(client.run.mock.calls.length).toBe(reads);
      x.advance(60_000);
      await (await resumed.schedule([x.f.project_id])).done;
      expect(x.check().status).toBe("interrupted");
      const summary = x.check().summary ?? "";
      expect(summary).toContain(
        `预检查超过 ${Math.ceil(limit / 60_000)} 分钟仍未收尾，按核对超时结束`,
      );
      expect(summary).toContain("不作为通过依据，请重新 request_check");
      expect(summary).toContain(
        state === "completed"
          ? "已向 GitHub 核实运行 123 已结束（结论 success）"
          : state === "running"
            ? "已向 GitHub 核实运行 123 仍为 in_progress 状态"
            : "未核实：读取 GitHub 运行状态失败",
      );
      // The lookup was read-only: one run read, never a second dispatch.
      expect(client.run.mock.calls.length).toBe(reads + 1);
      expect(client.dispatch).toHaveBeenCalledOnce();
      // The ended attempt releases the author's slot for a new request_check.
      expect(
        new GithubDispatchJournal(x.f.store)
          .all()
          .find((i) => i.attempt === x.check().attempt_id)?.abandoned,
      ).toBe("attempt_finished");
      if (state === "running") {
        await resumed.schedule([x.f.project_id]);
        await vi.waitFor(() =>
          expect(client.cancel).toHaveBeenCalledWith(123, expect.anything()),
        );
      }
      await (await resumed.schedule([x.f.project_id])).done;
      expect(
        x.f.state().events.filter((e) => e.type === "precheck_finished"),
      ).toHaveLength(1);
      expect(client.dispatch).toHaveBeenCalledOnce();
    } finally {
      lease();
      resumed.stop();
      await resumed.idle();
    }
  },
);

async function hostOpsCaller(x: Awaited<ReturnType<typeof setup>>) {
  const { createHostOpsAssignment, HOST_OPS_ROLE_TOOLS } = await import(
    "@cardigan/domain"
  );
  const { HostOpsService } = await import("@cardigan/host");
  const { f } = x;
  f.store.uow.run((tx) =>
    tx.roles.put(f.project_id, {
      role_id: "host_ops",
      role_version: 1,
      allowed_tools: HOST_OPS_ROLE_TOOLS,
      capabilities: [],
    }),
  );
  const ops = f.apply((s, a, p) =>
    createHostOpsAssignment(s, a, {}, p),
  ).assignment;
  const issued = f.store.issueToken({
    project_id: f.project_id,
    assignment_id: ops.id,
    role: { role_version: 1, allowed_tools: HOST_OPS_ROLE_TOOLS },
  });
  const host = new HostOpsService({
    store: f.store,
    runtime: {} as never,
    snapshot: async () => {
      throw new Error("Precheck recovery must not launch terminals");
    },
    settings: () => ({ merge_gate_enabled: true }),
    clock: f.clock,
  });
  const tool = mcp
    .hostOpsTools({ hostOps: host.tools })
    .find((t) => t.name === "host_ops_recheck_precheck");
  if (!tool) throw new Error("missing host_ops_recheck_precheck");
  const call = (p: {
    action: "reinspect" | "abandon";
    idempotency_key: string;
  }) =>
    tool.handler(
      {
        card_id: x.s.card.id,
        attempt_id: x.check().attempt_id,
        reason: "GitHub finished but the precheck still shows running",
        ...p,
      },
      {
        store: f.store,
        identity: mcp.unwrap(authenticate(f.store, issued.token)),
      },
    );
  return { ops, call };
}

test("C-773: host_ops reinspect clears a local wait and re-attaches the bound run at once; repeats are idempotent", async () => {
  const { x, client, remote, resumed, progress } =
    await boundAfterRestart("running");
  const { call, ops } = await hostOpsCaller(x);
  const author = Reflect.get(resumed, "prechecks") as AuthorPrechecks;
  const retry = Reflect.get(author, "retry") as Map<string, number>;
  // A long local backoff would otherwise keep this attempt silent.
  retry.set(x.check().attempt_id, Date.parse(x.f.clock.now()) + 86_400_000);
  const reads = client.run.mock.calls.length;
  try {
    await (await resumed.schedule([x.f.project_id])).done;
    expect(client.run.mock.calls.length).toBe(reads);
    const first = await call({ action: "reinspect", idempotency_key: "r-1" });
    expect(first).toMatchObject({ status: "requested", action: "reinspect" });
    // Same key replays the result; a new key while pending records nothing.
    expect(await call({ action: "reinspect", idempotency_key: "r-1" })).toEqual(
      first,
    );
    expect(
      await call({ action: "reinspect", idempotency_key: "r-2" }),
    ).toMatchObject({ status: "already_requested" });
    await expect(
      call({ action: "abandon", idempotency_key: "a-1" }),
    ).rejects.toThrow();
    const requests = () =>
      x.f
        .state()
        .events.filter((e) => e.type === "precheck_recovery_requested");
    expect(requests()).toHaveLength(1);
    expect(requests()[0]?.actor).toMatchObject({ assignment_id: ops.id });
    const round = await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.run.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_recovery_handled"),
    ).toMatchObject([
      {
        actor: { kind: "system" },
        payload: { request_id: requests()[0]?.id, outcome: "reattach" },
      },
    ]);
    expect(progress()).toContain(REATTACHED);
    remote.complete = true;
    x.advance();
    await resumed.schedule([x.f.project_id]);
    await round.done;
    expect(x.check().status).toBe("passed");
    expect(client.dispatch).toHaveBeenCalledOnce();
    await expect(
      call({ action: "reinspect", idempotency_key: "r-3" }),
    ).rejects.toThrow();
  } finally {
    resumed.stop();
    await resumed.idle();
  }
});

test("C-773: host_ops abandon ends a stuck precheck once, stating the GitHub state it verified, and never dispatches again", async () => {
  const { x, client, resumed } = await boundAfterRestart("running");
  const { call } = await hostOpsCaller(x);
  const { acquireMergeCheckCapacity } = await import("@cardigan/host");
  const lease = acquireMergeCheckCapacity(
    x.f.store,
    x.f.project_id,
    x.check().attempt_id,
  );
  try {
    await (await resumed.schedule([x.f.project_id])).done;
    expect(x.check().status).toBe("running");
    expect(
      await call({ action: "abandon", idempotency_key: "a-1" }),
    ).toMatchObject({ status: "requested", action: "abandon" });
    await (await resumed.schedule([x.f.project_id])).done;
    expect(x.check()).toMatchObject({
      status: "interrupted",
      summary:
        "主机运维已放弃此次预检查；已向 GitHub 核实运行 123 仍为 in_progress 状态；结果未经主机完整核验，不作为通过依据，请重新 request_check",
    });
    const handled = x.f
      .state()
      .events.filter((e) => e.type === "precheck_recovery_handled");
    expect(handled).toMatchObject([
      { actor: { kind: "system" }, payload: { outcome: "abandoned" } },
    ]);
    // The terminal record and its handling are one transaction.
    const finished = x.f
      .state()
      .events.filter((e) => e.type === "precheck_finished");
    expect(finished).toHaveLength(1);
    expect(handled[0]?.seq).toBe((finished[0]?.seq ?? 0) + 1);
    await expect(
      call({ action: "abandon", idempotency_key: "a-2" }),
    ).rejects.toThrow();
    await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.cancel).toHaveBeenCalledWith(123, expect.anything()),
    );
    expect(client.dispatch).toHaveBeenCalledOnce();
  } finally {
    lease();
    resumed.stop();
    await resumed.idle();
  }
});

test.each([
  ["the lock frees up", "failed"],
  ["the lock stays busy", "interrupted"],
] as const)(
  "C-773: a saved result still awaiting its HEAD proof past the stale limit settles instead of staying running (%s)",
  async (_case, expected) => {
    const x = await setup();
    await x.queue();
    x.git.checkHead
      .mockImplementationOnce(async () => "a".repeat(40))
      .mockRejectedValue(new RepositoryLockTimeoutError(1));
    const host = new AuthorPrechecks({
      ...x.options,
      staleAfterMs: () => 60_000,
    });
    await (await host.schedule([x.f.project_id])).done;
    expect(x.run).toHaveBeenCalledOnce();
    expect(x.check().status).toBe("running");
    x.advance(120_000);
    if (expected === "failed")
      x.git.checkHead
        .mockReset()
        .mockImplementation(async () => "a".repeat(40));
    await (await host.schedule([x.f.project_id])).done;
    await host.idle();
    if (expected === "failed")
      // The stale pass gives the saved result one more proof and records
      // that verified result (this fixture's check failed).
      expect(x.check()).toMatchObject({
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
      });
    else
      expect(x.check()).toMatchObject({
        status: "interrupted",
        summary:
          "预检查超过 1 分钟仍未收尾，检查结果已保存但未能核验分支HEAD，按核对超时结束；不作为通过依据，请重新 request_check",
      });
    expect(x.run).toHaveBeenCalledOnce();
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toHaveLength(1);
    expect(
      x.f.store.database
        .prepare("SELECT count(*) n FROM precheck_head_proofs")
        .get(),
    ).toEqual({ n: 0 });
    // Nothing is left to settle on later passes.
    x.advance(120_000);
    await (await host.schedule([x.f.project_id])).done;
    expect(
      x.f.state().events.filter((e) => e.type === "precheck_finished"),
    ).toHaveLength(1);
  },
);

test("C-773: host_ops abandon of a saved GitHub result still awaiting its HEAD proof ends it as unverified, with its handling in the same transaction", async () => {
  const { x, git, client, resumed } = await boundAfterRestart("completed");
  const { call } = await hostOpsCaller(x);
  git.checkHead.mockRejectedValue(new RepositoryLockTimeoutError(1));
  const proofs = () =>
    x.f.store.database
      .prepare("SELECT count(*) n FROM precheck_head_proofs")
      .get();
  try {
    const reads = client.run.mock.calls.length;
    const round = await resumed.schedule([x.f.project_id]);
    await vi.waitFor(() =>
      expect(client.run.mock.calls.length).toBeGreaterThan(reads),
    );
    x.advance();
    await resumed.schedule([x.f.project_id]);
    await round.done;
    await resumed.idle();
    expect(proofs()).toEqual({ n: 1 });
    expect(x.check().status).toBe("running");
    expect(
      await call({ action: "abandon", idempotency_key: "a-1" }),
    ).toMatchObject({ status: "requested", action: "abandon" });
    // Even once the lock frees up, abandon records no pass.
    git.checkHead.mockReset().mockImplementation(async () => "a".repeat(40));
    await (await resumed.schedule([x.f.project_id])).done;
    await resumed.idle();
    expect(x.check()).toMatchObject({
      status: "interrupted",
      summary:
        "主机运维已放弃此次预检查；检查结果已保存但未能核验分支HEAD，不作为通过依据，请重新 request_check",
    });
    expect(proofs()).toEqual({ n: 0 });
    const handled = x.f
      .state()
      .events.filter((e) => e.type === "precheck_recovery_handled");
    expect(handled).toMatchObject([
      { actor: { kind: "system" }, payload: { outcome: "abandoned" } },
    ]);
    const finished = x.f
      .state()
      .events.filter((e) => e.type === "precheck_finished");
    expect(finished).toHaveLength(1);
    expect(handled[0]?.seq).toBe((finished[0]?.seq ?? 0) + 1);
    expect(client.dispatch).toHaveBeenCalledOnce();
  } finally {
    resumed.stop();
    await resumed.idle();
  }
});

test("C-798: a precheck records the fingerprint of each step it runs, fixed when it starts running", async () => {
  const x = await setup();
  await x.queue();
  const expected = [
    {
      name: "test",
      fingerprint: checkStepFingerprint({
        name: "test",
        run: "synthetic-command",
      }),
    },
  ];
  // C-915: the executor it runs on is fixed the same way.
  const executor = executorFingerprint(x.settings.executor);
  x.options.run = vi.fn(async (input) => {
    expect(x.check().check_fingerprints).toBeUndefined();
    expect(x.check().executor_fingerprint).toBeUndefined();
    input.onReady?.();
    expect(x.check()).toMatchObject({
      status: "running",
      check_fingerprints: expected,
      executor_fingerprint: executor,
    });
    // A host configuration change during the run does not rewrite it.
    x.settings.checks = [{ name: "test", run: "another-command" }];
    return {
      status: "passed" as const,
      checks: [{ name: "test", status: "passed" as const, exit_code: 0 }],
      cleanup_errors: [],
    };
  });
  await (await new AuthorPrechecks(x.options).schedule([x.f.project_id])).done;
  expect(x.check()).toMatchObject({
    status: "passed",
    check_fingerprints: expected,
    executor_fingerprint: executor,
  });
  expect(executor).toMatch(/^[a-f0-9]{64}$/u);
  expect(
    checkStepFingerprint({ name: "test", run: "another-command" }),
  ).not.toBe(expected[0]?.fingerprint);
  expect(x.errors).toEqual([]);
});
