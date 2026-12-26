import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Assignment,
  Card,
  Role,
  Runtime,
  WorkItem,
} from "@cardigan/domain";
import {
  GIT_IDENTITY_CLEARED_EVENT,
  GIT_IDENTITY_CLEARED_LIMITS,
  queueRun,
  updateCard,
} from "@cardigan/domain";
import { CentralRepositoryService } from "@cardigan/git-service";
import { CentralGitTransport } from "@cardigan/git-transport";
import {
  EXPERIMENT_PRODUCER_PROMPT,
  parseLaunchConfig,
  START_FILE_NAME,
} from "@cardigan/roles";
import { type AgentExecution, executionPaths } from "@cardigan/runtime-herdr";
import { Store, writeRole } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { AgentGitTransport } from "./agent-git.js";
import { applyCommand } from "./commands.js";
import { launchRun } from "./launch.js";
import { RuntimeTargets } from "./runtime-targets.js";
import type { RuntimeWorker } from "./runtime-workers-config.js";
import { prepareRoleWorktree, worktreeBaselinePrompt } from "./worktree.js";

const original = "a".repeat(40),
  head = "b".repeat(40),
  latest = "c".repeat(40);
const project = "baseline";
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cg-baseline-"));
  const dataDir = join(root, "data"),
    agentRoot = join(root, "agent");
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(agentRoot, { mode: 0o2750 });
  await chmod(agentRoot, 0o2750);
  const central = join(dataDir, "central.git");
  await mkdir(central);
  const execution: AgentExecution = {
    mode: "agent-ssh",
    dataDir,
    agentRoot,
    gid: process.getgid?.() ?? 0,
    machine: "fixture",
    identityFile: join(root, "key"),
    knownHostsFile: join(root, "known_hosts"),
  };
  for (const path of [execution.identityFile, execution.knownHostsFile])
    await writeFile(path, "fixture", { mode: 0o600 });
  const path = join(agentRoot, "worktrees", project, "A-1");
  const branch = "agent/C-1/W-1";
  const clock = { now: () => "2026-01-01T00:00:00.000Z" };
  const assignment = {
    id: "A-1",
    scope: "work_item",
    work_item_id: "W-1",
    role_id: "coder",
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: "fixture",
    created_at: clock.now(),
    worktree_path: path,
    branch,
    base_sha: original,
  } as Assignment;
  const role: Role = {
    role_id: "coder",
    version: 1,
    display_name: "Coder",
    kind: "work",
    harness: "codex",
    core_prompt: "Fixture",
    launch_profile_ref: "fixture",
    allowed_tools: ["whoami", "finish_run"],
    capabilities: [],
    abilities: [],
    worktree: "write",
    required_machine_tags: [],
  };
  const store = Store.open({ dataDir });
  store.createProject({ id: project, name: "Baseline" });
  store.setProjectRepo({
    project_id: project,
    repo_path: central,
    base_branch: "main",
  });
  store.uow.run((tx) => {
    writeRole(tx, project, role, { mode: "add" });
    tx.cards.put(project, {
      id: "C-1",
      project_id: project,
      title: "Baseline",
      goal: "Refresh",
      acceptance_criteria: ["Refresh"],
      source: { kind: "quote", text: "Fixture" },
      repo: central,
      base_branch: "main",
      status: "in_progress",
      priority: 0,
      template: "dev",
      merge_policy: "confirm",
      out_of_scope: [],
      related_cards: [],
      created_by: "human",
      created_at: clock.now(),
    } as Card);
    tx.work_items.put(project, {
      id: "W-1",
      card_id: "C-1",
      title: "Implement",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      status: "changes_requested",
      assignment_id: assignment.id,
    } as WorkItem);
    tx.assignments.put(project, assignment);
  });
  vi.spyOn(
    CentralRepositoryService.prototype,
    "ensureCentral",
  ).mockResolvedValue(central);
  vi.spyOn(
    CentralRepositoryService.prototype,
    "ensureBranch",
  ).mockResolvedValue(central);
  vi.spyOn(AgentGitTransport.prototype, "ensureClone").mockImplementation(
    async (_, repository) => {
      await mkdir(repository, { recursive: true });
      await chmod(repository, 0o2770);
    },
  );
  vi.spyOn(AgentGitTransport.prototype, "listWorktrees").mockResolvedValue([
    { path, branch, head },
  ]);
  vi.spyOn(AgentGitTransport.prototype, "resolveCommit").mockResolvedValue(
    latest,
  );
  const clearIdentity = vi
    .spyOn(AgentGitTransport.prototype, "clearCommitIdentity")
    .mockResolvedValue([]);
  const push = vi
    .spyOn(CentralGitTransport.prototype, "pushBaseline")
    .mockResolvedValue(undefined);
  const provision = vi.fn(async () => {
    expect(push).toHaveBeenCalled();
    return {
      ok: true,
      value: {
        machine_id: "local",
        runtime_machine: "fixture",
        terminal_ref: "fixture",
        agent_name: "fixture",
      },
    };
  });
  const runtime = { provision, release: vi.fn() } as unknown as Runtime;
  const host = {
    store,
    dataDir,
    execution,
    runtime,
    clock,
    mcpUrl: "http://localhost/mcp",
    launch: {
      config: parseLaunchConfig({
        profiles: {
          fixture: {
            harness: "codex",
            model: "fixture",
            config: { model_reasoning_effort: "high" },
            args: ["-c", 'model_reasoning_effort="low"'],
          },
        },
      }),
      secrets: {},
    },
  };
  const actor = {
    kind: "human" as const,
    project_id: project,
    member_id: "M-1",
    project_role: "owner" as const,
    via: "cli" as const,
  };
  const run = applyCommand(store, {
    project,
    actor,
    clock,
    reduce: (s, a, p) =>
      queueRun(
        s,
        a,
        {
          assignment_id: assignment.id,
          model: "fixture",
          agent_cli_version: "fixture",
        },
        p,
      ),
  });
  return {
    root,
    host,
    assignment,
    actor,
    run,
    push,
    provision,
    central,
    clearIdentity,
    close: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test.each(["fix", "followup"] as const)(
  "%s Run pushes the baseline before provision and includes its SHA in the first prompt",
  async (kind) => {
    const s = await fixture();
    try {
      const run = { ...s.run, kind };
      s.host.store.uow.run((tx) => tx.runs.put(project, run));
      const launched = await launchRun(s.host, {
        project,
        assignment_id: s.assignment.id,
        actor: s.actor,
        run,
        first_prompt: `[bell] kind=${kind}`,
      });
      expect(s.push).toHaveBeenCalledWith(
        s.central,
        join(s.host.execution.agentRoot, "repos", project),
        expect.any(String),
      );
      const prompt = await readFile(join(launched.run_dir, "first.md"), "utf8");
      expect(prompt).toContain(`[bell] kind=${kind}`);
      expect(prompt).toContain(`origin/main：${latest}`);
      expect(s.provision).toHaveBeenCalledTimes(1);
      expect(
        s.host.store.uow.read((tx) =>
          tx.assignments.get(project, s.assignment.id),
        ),
      ).toMatchObject({ base_sha: original, branch: s.assignment.branch });
      // C-106: the Run records the launched session's harness and the effort
      // its compiled arguments actually pass (the later override wins).
      expect(
        s.host.store.uow.read((tx) => tx.runs.get(project, run.id)),
      ).toMatchObject({ harness: "codex", effort: "low" });
      // The live-session beforeWake path uses the same preparation and prompt.
      const worktree = await prepareRoleWorktree(
        s.host,
        project,
        s.assignment.id,
      );
      expect(worktreeBaselinePrompt(worktree)).toContain(
        `origin/main：${latest}`,
      );
      expect(s.push).toHaveBeenCalledTimes(2);
    } finally {
      await s.close();
    }
  },
);

test("C-948: only an experiment card's producer gets the report guidance on start and wake", async () => {
  const s = await fixture();
  try {
    vi.spyOn(AgentGitTransport.prototype, "fetch").mockResolvedValue();
    // A dev card's writer prompt stays as before.
    const dev = await prepareRoleWorktree(s.host, project, s.assignment.id);
    expect(dev?.experiment).toBeUndefined();
    expect(worktreeBaselinePrompt(dev)).not.toContain("实验卡");
    // The experiment producer's detached start-point worktree (C-946).
    const { branch: _branch, ...detached } = s.assignment;
    s.host.store.uow.run((tx) => {
      const card = tx.cards.get(project, "C-1" as Card["id"]);
      if (!card) throw new Error("missing card");
      tx.cards.put(project, {
        ...card,
        template: "experiment",
        merge_policy: "none",
      });
      tx.assignments.put(project, detached as Assignment);
    });
    vi.mocked(AgentGitTransport.prototype.listWorktrees).mockResolvedValue([
      { path: s.assignment.worktree_path ?? "", head: original },
    ]);
    const worktree = await prepareRoleWorktree(
      s.host,
      project,
      s.assignment.id,
    );
    expect(worktree).toMatchObject({
      experiment: true,
      start_point: { point: "main", sha: original },
    });
    const prompt = worktreeBaselinePrompt(worktree) ?? "";
    expect(prompt).toContain("本卡不合并");
    expect(prompt).toContain(EXPERIMENT_PRODUCER_PROMPT);
    for (const part of [
      "结论（可行／不可行／有条件可行）",
      "关键数据和证据",
      "代价",
      "建议下一步",
    ])
      expect(prompt).toContain(part);
  } finally {
    await s.close();
  }
});

test("C-1087: only a promoted card's producer is told to rebase the experiment branch onto the latest baseline", async () => {
  const s = await fixture();
  try {
    vi.spyOn(AgentGitTransport.prototype, "fetch").mockResolvedValue();
    const dev = await prepareRoleWorktree(s.host, project, s.assignment.id);
    expect(dev?.promotion).toBeUndefined();
    expect(worktreeBaselinePrompt(dev)).not.toContain("转正");
    const head = "e".repeat(40);
    const promote = (producer: string) =>
      s.host.store.uow.run((tx) => {
        const card = tx.cards.get(project, "C-1" as Card["id"]);
        if (!card) throw new Error("missing card");
        tx.cards.put(project, {
          ...card,
          merge_policy: "confirm",
          promoted_from: {
            card_id: "C-9" as Card["id"],
            work_item_id: "W-90" as never,
            delivery_id: "D-90" as never,
            head_sha: head,
            start_sha: original,
            ref: "refs/cardigan/experiments/C-9/W-90",
            producer_work_item_id: producer as never,
          },
        });
      });
    promote(s.assignment.work_item_id);
    const worktree = await prepareRoleWorktree(
      s.host,
      project,
      s.assignment.id,
    );
    expect(worktree).toMatchObject({
      branch: s.assignment.branch,
      promotion: { experiment_card_id: "C-9", head_sha: head },
    });
    const prompt = worktreeBaselinePrompt(worktree) ?? "";
    expect(prompt).toContain(
      `本卡转正自实验卡 C-9：分支从实验提交 ${head} 开始`,
    );
    expect(prompt).toContain("git rebase origin/main");
    expect(prompt).toContain("相对主线的完整差异");
    // Another producer of the same card is not the promoted one.
    promote("W-99");
    const other = await prepareRoleWorktree(s.host, project, s.assignment.id);
    expect(other?.promotion).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("C-888: identity keys removed from the shared clone become a system finding on the card", async () => {
  const s = await fixture();
  try {
    const leftovers = [
      { key: "user.name", value: "后裔·森" },
      { key: "user.email", value: `${"x".repeat(300)}@cardigan.invalid` },
    ];
    s.clearIdentity.mockResolvedValueOnce(leftovers);
    const run = { ...s.run, kind: "fix" as const };
    s.host.store.uow.run((tx) => tx.runs.put(project, run));
    // The launch path prepares the worktree and records what it removed.
    await launchRun(s.host, {
      project,
      assignment_id: s.assignment.id,
      actor: s.actor,
      run,
      first_prompt: "[bell] kind=fix",
    });
    expect(s.clearIdentity).toHaveBeenCalledWith(
      join(s.host.execution.agentRoot, "repos", project),
    );
    const recorded = () =>
      s.host.store.uow.read((tx) =>
        tx.events
          .listAfter(project, "C-1" as never, 0)
          .filter((e) => e.type === GIT_IDENTITY_CLEARED_EVENT),
      );
    expect(recorded()).toHaveLength(1);
    const [event] = recorded();
    expect(event).toMatchObject({
      card_id: "C-1",
      actor: { kind: "system" },
      payload: { assignment_id: "A-1", work_item_id: "W-1" },
    });
    // Long values are clipped to the domain bound, never rejected.
    const { entries } = (event?.payload ?? { entries: [] }) as {
      entries: { value: string }[];
    };
    expect(entries[0]?.value).toBe("后裔·森");
    expect(entries[1]?.value).toHaveLength(GIT_IDENTITY_CLEARED_LIMITS.value);
    expect(entries[1]?.value.endsWith("…")).toBe(true);
    // A clean shared config records nothing.
    const worktree = await prepareRoleWorktree(
      s.host,
      project,
      s.assignment.id,
    );
    expect(worktree?.identity_cleared).toBeUndefined();
    expect(recorded()).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("baseline push failure aborts the queued launch without provisioning an Agent", async () => {
  const s = await fixture();
  try {
    s.push.mockRejectedValue(new Error("baseline transfer failed"));
    await expect(
      launchRun(s.host, {
        project,
        assignment_id: s.assignment.id,
        actor: s.actor,
        run: s.run,
      }),
    ).rejects.toThrow("baseline transfer failed");
    expect(s.provision).not.toHaveBeenCalled();
    expect(
      s.host.store.uow.read((tx) => tx.runs.get(project, s.run.id)),
    ).toMatchObject({ status: "cancelled", outcome: "failed" });
    await expect(
      prepareRoleWorktree(s.host, project, s.assignment.id),
    ).rejects.toThrow("baseline transfer failed");
  } finally {
    await s.close();
  }
});

test.each(["before launch", "during provision"])(
  "C-217: card cancellation %s prevents Agent startup and late dispatch",
  async (timing) => {
    const s = await fixture();
    const cancel = () =>
      applyCommand(s.host.store, {
        project,
        actor: s.actor,
        clock: s.host.clock,
        reduce: (state, actor, ports) =>
          updateCard(
            state,
            actor,
            { card_id: "C-1" as never, status: "cancelled" },
            ports,
          ),
      });
    try {
      vi.mocked(s.host.runtime.release).mockResolvedValue({
        ok: true,
        value: undefined,
      });
      if (timing === "before launch") cancel();
      else
        s.provision.mockImplementationOnce(async () => {
          cancel();
          return {
            ok: true,
            value: {
              machine_id: "local",
              runtime_machine: "fixture",
              terminal_ref: "fixture",
              agent_name: "fixture",
            },
          };
        });
      await expect(
        launchRun(s.host, {
          project,
          assignment_id: s.assignment.id,
          actor: s.actor,
          run: s.run,
        }),
      ).rejects.toThrow();
      expect(s.provision).toHaveBeenCalledTimes(
        timing === "before launch" ? 0 : 1,
      );
      expect(s.host.runtime.release).toHaveBeenCalledTimes(
        timing === "before launch" ? 0 : 1,
      );
      const { runDir } = executionPaths(
        s.host.execution,
        project,
        s.assignment.id,
      );
      await expect(
        readFile(join(runDir, START_FILE_NAME)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        s.host.store.uow.read((tx) => tx.runs.get(project, s.run.id)),
      ).toMatchObject({ status: "cancelled", outcome: "failed" });
      expect(
        s.host.store.uow
          .run((tx) => tx.tokensForAssignment(project, s.assignment.id))
          .every((t) => t.revoked_at !== null),
      ).toBe(true);
      expect(
        s.host.store.uow
          .read((tx) => tx.events.listAfter(project, "C-1" as never, 0))
          .some((e) => e.type === "run_dispatched"),
      ).toBe(false);
    } finally {
      await s.close();
    }
  },
);

test("workspace routing rejects missing helpers, unregistered machines and stale bindings without enabling remote launch", async () => {
  const s = await fixture();
  try {
    const machine = {
      id: "worker-a",
      label: "Worker",
      herdr_machine: "fixture",
      os: "linux",
      arch: "x64",
      tags: [],
      status: "online" as const,
      max_assignments: 1,
      last_seen: s.host.clock.now(),
    };
    s.host.store.uow.run((tx) => tx.machines.put(project, machine));
    let workers: RuntimeWorker[] = [
      {
        machine_id: machine.id,
        project_id: project,
        os: machine.os,
        arch: machine.arch,
        session: "fixture",
        generation: "one",
        execution: s.host.execution,
      },
    ];
    const created = await RuntimeTargets.create({
      execution: s.host.execution,
      store: s.host.store,
      workers: () => workers,
    });
    if (!created.ok) throw new Error("Missing target resolver");
    const targets = created.value,
      assignment = { ...s.assignment, machine_id: machine.id };
    expect(() => targets.forWorkspace(project, assignment)).toThrow(/rejected/);
    const worker = workers[0];
    if (!worker) throw new Error("Missing fixture worker");
    workers = [
      {
        ...worker,
        execution: {
          ...worker.execution,
          gitHelper: {
            python: "/usr/bin/python3",
            path: "/opt/worker/worker-git.py",
          },
        },
      },
    ];
    const target = targets.forWorkspace(project, assignment);
    expect(target.execution.target?.machine_id).toBe(machine.id);
    expect(() =>
      targets.forWorkspace(project, { ...assignment, machine_id: "unknown" }),
    ).toThrow(/rejected/);
    await expect(targets.forLaunch(project, assignment)).rejects.toThrow(
      /rejected/,
    );
    const bound = {
      ...assignment,
      runtime_ref: {
        machine_id: machine.id,
        runtime_machine: "fixture",
        terminal_ref: "fixture/t1",
        agent_name: "fixture",
        target: target.execution.target,
      },
    } as Assignment;
    // Shared Git can be prepared before launch opt-in, but a session-bound
    // worktree cannot be touched with a revoked runtime binding.
    expect(() => targets.forWorkspace(project, bound)).toThrow(
      "remote_launch_disabled",
    );
    workers = workers.map((w) => ({ ...w, allow_remote_launch: true }));
    expect(targets.forWorkspace(project, bound).execution.target).toEqual(
      target.execution.target,
    );
    workers = workers.map((w) => ({ ...w, generation: "two" }));
    expect(() => targets.forWorkspace(project, bound)).toThrow(/rejected/);
    s.host.store.uow.run((tx) =>
      tx.machines.put(project, { ...machine, status: "offline" }),
    );
    expect(() => targets.forWorkspace(project, assignment)).toThrow(/rejected/);
  } finally {
    await s.close();
  }
});
