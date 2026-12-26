/**
 * C-1087: promoting a finished experiment. The promoted card's producer
 * branch starts at the pinned experiment commit; the Assignment's recorded
 * base is the baseline commit the experiment forked from, so after the author
 * rebases onto the latest baseline the delivery inventories hold the whole
 * change against the baseline, experiment commits included. Real Git,
 * assembled like the host.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  Assignment,
  Card,
  DeliveryEvidence,
  Role,
  WorkItem,
} from "@cardigan/domain";
import {
  CentralRepositoryService,
  type EnsureWorktreeInput,
  GitDeliveryVerifier,
  GitWorktreeService,
} from "@cardigan/git-service";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CentralGitTransport, LocalGitTransport } from "./index.js";

const exec = promisify(execFile);
const git = async (path: string, ...args: string[]) =>
  (
    await exec(
      "git",
      [
        "-C",
        path,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { timeout: 20000 },
    )
  ).stdout.trim();

async function commit(repo: string, file: string, body: string) {
  await writeFile(join(repo, file), body);
  await git(repo, "add", file);
  await git(repo, "commit", "-qm", file);
  return git(repo, "rev-parse", "HEAD");
}

let root: string, source: string, data: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cardigan-promotion-"));
  source = join(root, "source");
  data = join(root, "data");
  await mkdir(source);
  await git(source, "init", "-qb", "main");
  await commit(source, "README.md", "main\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const central = () =>
  new CentralRepositoryService(new CentralGitTransport({ dataDir: data }), {
    dataDir: data,
  });
const service = () =>
  new GitWorktreeService(new LocalGitTransport(), central(), {
    dataDir: data,
  });
const project = () => ({
  project_id: "p",
  source_repo: source,
  base_branch: "main",
});
const centralPath = () => join(data, "central", "p.git");

function input(
  n: number,
  card: Partial<Card>,
  assignment: Partial<Assignment> = {},
): EnsureWorktreeInput {
  const a = `A-${n}`,
    w = `W-${n}`,
    c = card.id ?? "C-1";
  return {
    project_id: "p",
    source_repo: source,
    card: {
      id: c,
      project_id: "p",
      title: "Card",
      goal: "Goal",
      acceptance_criteria: [],
      source: { kind: "quote", text: "x" },
      out_of_scope: [],
      related_cards: [],
      repo: source,
      base_branch: "main",
      priority: 1,
      status: "todo",
      template: "experiment",
      created_by: "human",
      created_at: "2026-01-01T00:00:00Z",
      merge_policy: "none",
      ...card,
    } as Card,
    work_item: {
      id: w,
      card_id: c,
      title: "Produce",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      assignment_id: a,
      status: "todo",
    } as WorkItem,
    assignment: {
      id: a,
      scope: "work_item",
      work_item_id: w,
      role_id: "coder",
      role_version: 1,
      status: "active",
      runtime_state: "not_provisioned",
      machine_id: "local",
      runtime_ref: null,
      mcp_token_id: "fixture",
      created_at: "2026-01-01T00:00:00Z",
      ...assignment,
    } as Assignment,
    role: {
      role_id: "coder",
      version: 1,
      worktree: "write",
      required_machine_tags: [],
    } as unknown as Role,
  };
}

/** Run an experiment to a pinned commit, as C-946 does on its report. */
async function pinnedExperiment() {
  const request = input(1, {});
  const placed = await service().ensureWorktree(request);
  if (!placed) throw new Error("No experiment worktree");
  const assignment = {
    ...request.assignment,
    worktree_path: placed.worktree_path,
    base_sha: placed.base_sha,
  } as Assignment;
  await commit(placed.worktree_path, "spike.ts", "export const fast = 1;\n");
  const head = await commit(
    placed.worktree_path,
    "spike-tests.ts",
    "test(fast)\n",
  );
  const exposed = await service().exposeExperimentHead({
    project_id: "p",
    assignment,
  });
  if (!exposed) throw new Error("No experiment head");
  const staged = await new GitDeliveryVerifier(
    central(),
    project(),
  ).prepareExperiment(assignment, "C-1", "W-1", exposed);
  const captured = "value" in staged ? staged.value : await staged.publish();
  if (!captured.ok || !captured.value?.ref) throw new Error("Not pinned");
  return {
    start: placed.base_sha,
    head,
    ref: captured.value.ref,
  };
}

const promoted = (
  experiment: { head: string; start: string; ref: string },
  extra: Partial<Card> = {},
): Partial<Card> => ({
  id: "C-2",
  template: "dev",
  merge_policy: "confirm",
  promoted_from: {
    card_id: "C-1" as never,
    work_item_id: "W-1" as never,
    delivery_id: "D-1" as never,
    head_sha: experiment.head,
    start_sha: experiment.start,
    ref: experiment.ref,
    producer_work_item_id: "W-2" as never,
  },
  ...extra,
});

const detail = (evidence: readonly DeliveryEvidence[], key: string) =>
  evidence.find((e) => e.details[key] !== undefined)?.details[key] as
    | Record<string, unknown>
    | undefined;
const paths = (inventory: Record<string, unknown> | undefined) =>
  ((inventory?.changes as { path: string }[] | undefined) ?? [])
    .map((c) => c.path)
    .sort();

test("C-1087: the promoted producer branch starts at the experiment commit and its base is the baseline", async () => {
  const experiment = await pinnedExperiment();
  // The baseline moves on after the experiment was pinned.
  const moved = await commit(source, "MAIN2", "later\n");
  const request = input(2, promoted(experiment));
  const placed = await service().ensureWorktree(request);
  if (!placed) throw new Error("No promoted worktree");
  expect(placed).toMatchObject({
    branch: "agent/C-2/W-2",
    base_sha: experiment.start,
    baseline: { ref: "origin/main", sha: moved },
    promotion: { head_sha: experiment.head, base_sha: experiment.start },
  });
  expect(placed).not.toHaveProperty("start_point");
  const path = placed.worktree_path;
  // A real branch (not detached) whose first commit is the experiment's.
  expect(await git(path, "symbolic-ref", "--short", "HEAD")).toBe(
    "agent/C-2/W-2",
  );
  expect(await git(path, "rev-parse", "HEAD")).toBe(experiment.head);
  expect(
    await git(
      centralPath(),
      "rev-parse",
      "refs/cardigan/candidates/promote/A-2",
    ),
  ).toBe(experiment.head);

  // The author rebases onto the latest baseline, fixes something, delivers.
  await git(path, "rebase", "-q", "origin/main");
  const sha = await commit(path, "review-fix.ts", "fixed\n");
  const assignment = {
    ...request.assignment,
    branch: placed.branch,
    worktree_path: path,
    base_sha: placed.base_sha,
  } as Assignment;
  const verified = await new GitDeliveryVerifier(central(), project()).verify(
    { kind: "git_head", value: sha },
    assignment,
  );
  if (!verified.ok) throw new Error(verified.error.message);
  const evidence = verified.value;
  // The author's own change against the latest baseline is the whole
  // promotion: both experiment commits and the fix, never only the fix.
  expect(detail(evidence, "own_path_inventory")).toMatchObject({
    base_sha: moved,
    baseline_sha: moved,
    assignment_base_sha: experiment.start,
    complete: true,
    paths: ["review-fix.ts", "spike-tests.ts", "spike.ts"],
  });
  // The full inventory starts at the baseline commit the experiment forked
  // from; it only widens with the baseline commits rebased in.
  const full = detail(evidence, "role_rule_inventory");
  expect(full?.base_sha).toBe(experiment.start);
  expect(paths(full)).toEqual([
    "MAIN2",
    "review-fix.ts",
    "spike-tests.ts",
    "spike.ts",
  ]);
  expect(evidence.find((e) => e.kind === "commit")?.details).toMatchObject({
    base_sha: experiment.start,
    commits_ahead: 4,
  });
  // A later Run reuses the branch untouched.
  const again = await service().ensureWorktree({ ...request, assignment });
  expect(again?.branch).toBe("agent/C-2/W-2");
  expect(again?.base_sha).toBe(experiment.start);
  expect(await git(path, "rev-parse", "HEAD")).toBe(sha);
});

test("C-1087: other items, no-merge cards and missing experiment commits never start at the experiment", async () => {
  const experiment = await pinnedExperiment();
  const main = await git(source, "rev-parse", "main");
  // Another producer of the promoted card starts from the baseline as usual.
  const other = input(3, {
    ...promoted(experiment),
    promoted_from: {
      ...(promoted(experiment).promoted_from as Card["promoted_from"] & object),
      producer_work_item_id: "W-9" as never,
    },
  });
  const plain = await service().ensureWorktree(other);
  expect(plain?.branch).toBe("agent/C-2/W-3");
  expect(plain?.base_sha).toBe(main);
  expect(plain).not.toHaveProperty("promotion");
  // A commit the central repository no longer has fails closed.
  const gone = input(2, promoted({ ...experiment, head: "9".repeat(40) }));
  await expect(service().ensureWorktree(gone)).rejects.toThrow(
    /no longer in the central repository/u,
  );
});
