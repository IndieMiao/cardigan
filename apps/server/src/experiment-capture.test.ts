import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Assignment, Card, Role, WorkItem } from "@cardigan/domain";
import {
  CentralRepositoryService,
  GitWorktreeService,
} from "@cardigan/git-service";
import {
  CentralGitTransport,
  LocalGitTransport,
} from "@cardigan/git-transport";
import { afterEach, beforeEach, expect, test } from "vitest";
import { gitRoots, ServerGit } from "./git.js";
import { m4Fixture } from "./m4-fixtures.js";

/**
 * C-946: the server's delivery verifier reads an experiment producer's
 * detached worktree, pins its commit in the central repository and returns
 * the start..commit patch for the report.
 */
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();
function commit(root: string, path: string, text: string) {
  writeFileSync(join(root, path), text);
  git(root, "add", path);
  git(root, "commit", "-qm", path);
  return git(root, "rev-parse", "HEAD");
}

let f: ReturnType<typeof m4Fixture>;
beforeEach(() => {
  f = m4Fixture();
});
afterEach(() => f.close());

test("C-946: the server verifier pins the experiment worktree commit and returns its patch", async () => {
  const source = join(f.dataDir, "source");
  git(f.dataDir, "init", "-q", "-b", "main", source);
  const start = commit(source, "README.md", "main\n");
  f.store.setProjectRepo({
    project_id: f.project_id,
    repo_path: source,
    base_branch: "main",
  });
  const serverGit = new ServerGit({ store: f.store, dataDir: f.dataDir });
  const project = serverGit.projectOf(f.project_id);
  if (!project) throw new Error("missing project");
  // The host's worktree preparation, with the same roots as ServerGit.
  const worktrees = new GitWorktreeService(
    new LocalGitTransport(),
    new CentralRepositoryService(
      new CentralGitTransport({ dataDir: f.dataDir }),
      {
        dataDir: f.dataDir,
        repositoriesRoot: gitRoots({ mode: "local" } as never, f.dataDir)
          .repositoriesRoot,
      },
    ),
    {
      dataDir: f.dataDir,
      ...gitRoots({ mode: "local" } as never, f.dataDir),
    },
  );
  const assignment = {
    id: "A-7",
    scope: "work_item",
    work_item_id: "W-7",
    role_id: "coder",
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    machine_id: "local",
    runtime_ref: null,
    mcp_token_id: "fixture",
    created_at: "2030-01-01T00:00:00.000Z",
  } as Assignment;
  const placed = await worktrees.ensureWorktree({
    project_id: f.project_id,
    source_repo: source,
    assignment,
    role: {
      role_id: "coder",
      version: 1,
      worktree: "write",
    } as unknown as Role,
    card: {
      id: "C-7",
      project_id: f.project_id,
      template: "experiment",
      merge_policy: "none",
      repo: source,
      base_branch: "main",
    } as Card,
    work_item: {
      id: "W-7",
      card_id: "C-7",
      kind: "produce",
      assignment_id: "A-7",
    } as WorkItem,
  });
  expect(placed?.start_point).toEqual({ point: "main", sha: start });
  const path = placed?.worktree_path ?? "";
  const head = commit(path, "spike.txt", "fast\n");
  const verifier = serverGit.verifierFor(f.project_id);
  const recorded = { ...assignment, worktree_path: path, base_sha: start };
  const captured = await verifier.captureExperiment?.({
    assignment: recorded,
    card_id: "C-7" as Card["id"],
    work_item_id: "W-7" as WorkItem["id"],
  });
  expect(captured).toMatchObject({
    ok: true,
    value: {
      start_sha: start,
      head_sha: head,
      commits: 1,
      ref: "refs/cardigan/experiments/C-7/W-7",
      patch: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    },
  });
  expect(
    git(
      join(f.dataDir, "central", `${f.project_id}.git`),
      "rev-parse",
      "refs/cardigan/experiments/C-7/W-7",
    ),
  ).toBe(head);
  // No worktree recorded: nothing to capture, the report still goes through.
  expect(
    await verifier.captureExperiment?.({
      assignment,
      card_id: "C-7" as Card["id"],
      work_item_id: "W-7" as WorkItem["id"],
    }),
  ).toEqual({ ok: true, value: undefined });
});
