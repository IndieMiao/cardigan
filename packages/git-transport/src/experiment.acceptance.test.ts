/**
 * C-946: an experiment card's producer starts detached at the baseline's
 * latest commit; a report pins the worktree's commit in the central
 * repository with its start..commit patch. Real Git, assembled like the host.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Assignment, Card, Role, WorkItem } from "@cardigan/domain";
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
  root = await mkdtemp(join(tmpdir(), "cardigan-experiment-"));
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

function input(
  n: number,
  card: Partial<Card>,
  item: Partial<WorkItem> = {},
): EnsureWorktreeInput {
  const a = `A-${n}`,
    w = `W-${n}`;
  return {
    project_id: "p",
    source_repo: source,
    card: {
      id: "C-1",
      project_id: "p",
      title: "Release",
      goal: "Package",
      acceptance_criteria: [],
      source: { kind: "quote", text: "release" },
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
      card_id: "C-1",
      title: "Package",
      kind: "produce",
      role_id: "coder",
      required: true,
      depends_on: [],
      completion_criteria: [],
      assignment_id: a,
      status: "todo",
      ...item,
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
    } as Assignment,
    role: {
      role_id: "coder",
      version: 1,
      worktree: "write",
      required_machine_tags: [],
    } as unknown as Role,
  };
}
const centralPath = () => join(data, "central", "p.git");
const project = () => ({
  project_id: "p",
  source_repo: source,
  base_branch: "main",
});

/**
 * Place the experiment worktree; the Assignment then records it like the host.
 * `item` puts a later Assignment on an earlier one's work item (C-1088).
 */
async function placed(n: number, card: Partial<Card> = {}, item?: string) {
  const plain = input(n, card);
  const request = item
    ? {
        ...plain,
        work_item: { ...plain.work_item, id: item } as WorkItem,
        assignment: { ...plain.assignment, work_item_id: item } as Assignment,
      }
    : plain;
  const work_item_id = item ?? `W-${n}`;
  const result = await service().ensureWorktree(request);
  if (!result) throw new Error("No worktree");
  const assignment = {
    ...request.assignment,
    worktree_path: result.worktree_path,
    base_sha: result.base_sha,
  } as Assignment;
  const capture = async (previous?: string, origin?: string) => {
    const exposed = await service().exposeExperimentHead({
      project_id: "p",
      assignment,
    });
    if (!exposed) return undefined;
    const staged = await new GitDeliveryVerifier(
      central(),
      project(),
    ).prepareExperiment(
      assignment,
      "C-1",
      work_item_id,
      exposed,
      previous,
      origin,
    );
    return "value" in staged ? staged.value : staged.publish();
  };
  return { result, path: result.worktree_path, assignment, capture };
}

test("without a start point the producer starts detached at the baseline's latest commit", async () => {
  // The central repository already exists; the source moves on afterwards.
  await placed(1, { template: "dev", merge_policy: "confirm" });
  const latest = await commit(source, "LATEST", "new\n");
  const { result, path } = await placed(2);
  expect(result).toEqual({
    worktree_path: path,
    base_sha: latest,
    start_point: { point: "main", sha: latest },
  });
  expect(await git(path, "rev-parse", "HEAD")).toBe(latest);
  await expect(git(path, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
  // An explicit start point still wins (C-728).
  const first = await git(source, "rev-parse", "HEAD~1");
  const pinned = await placed(3, { start_point: first });
  expect(pinned.result.start_point).toEqual({ point: first, sha: first });
});

test("a report pins the worktree commit and its start..commit patch applies to the start", async () => {
  const f = await placed(1);
  const start = f.result.base_sha;
  // Nothing committed yet: only the report, no ref and no patch.
  await writeFile(join(f.path, "README.md"), "dirty\n");
  expect(await f.capture()).toEqual({
    ok: true,
    value: {
      start_sha: start,
      head_sha: start,
      commits: 0,
      uncommitted_changes: true,
      // C-1111: nothing committed, nothing changed.
      changes: { file_count: 0, files: [] },
    },
  });
  await git(f.path, "checkout", "--", "README.md");
  await commit(f.path, "spike.ts", "export const fast = true;\n");
  await writeFile(join(f.path, "blob.bin"), Buffer.from([0, 1, 2, 255, 254]));
  await git(f.path, "add", "blob.bin");
  await git(f.path, "commit", "-qm", "binary");
  const head = await git(f.path, "rev-parse", "HEAD");
  const captured = await f.capture();
  if (!captured?.ok) throw new Error("capture failed");
  const ref = "refs/cardigan/experiments/C-1/W-1";
  expect(captured.value).toMatchObject({
    start_sha: start,
    head_sha: head,
    commits: 2,
    ref,
  });
  expect(captured.value).not.toHaveProperty("uncommitted_changes");
  // C-1111: the files start..head changes, the binary one flagged.
  expect(captured.value.changes).toEqual({
    file_count: 2,
    files: [
      { path: "blob.bin", status: "A", binary: true },
      { path: "spike.ts", status: "A", binary: false },
    ],
  });
  expect(await git(centralPath(), "rev-parse", ref)).toBe(head);
  // Not a candidate ref: the 14-day candidate retention never lists it.
  expect(
    await git(centralPath(), "for-each-ref", "refs/cardigan/candidates/"),
  ).not.toContain(head);
  const patch = captured.value.patch;
  if (!patch) throw new Error("missing patch");
  const text = Buffer.from(patch.content).toString("latin1");
  expect(text).toContain(`commit ${head}`);
  expect(text).toContain("spike.ts");
  // The patch reproduces the experiment tree on top of the start commit.
  const check = join(root, "check");
  await git(source, "worktree", "add", "-q", "--detach", check, start);
  await writeFile(join(root, "experiment.patch"), patch.content);
  await git(check, "apply", "--index", join(root, "experiment.patch"));
  expect(await git(check, "write-tree")).toBe(
    await git(centralPath(), "rev-parse", `${head}^{tree}`),
  );
  // A later report moves the pin forward.
  const next = await commit(f.path, "more.ts", "x\n");
  expect((await f.capture())?.ok).toBe(true);
  expect(await git(centralPath(), "rev-parse", ref)).toBe(next);
});

test("a worktree moved off its start point is refused, not pinned", async () => {
  const f = await placed(1);
  await git(f.path, "checkout", "-q", "--orphan", "elsewhere");
  await git(f.path, "rm", "-rqf", ".");
  await commit(f.path, "other.txt", "x\n");
  await git(f.path, "checkout", "-q", "--detach");
  const captured = await f.capture();
  expect(captured?.ok).toBe(false);
  await expect(
    git(
      centralPath(),
      "rev-parse",
      "--verify",
      "-q",
      "refs/cardigan/experiments/C-1/W-1",
    ),
  ).rejects.toThrow();
});

test("C-1088: each version continues the previous one; a rewrite is refused and a new producer starts at the last version", async () => {
  const f = await placed(1);
  const ref = "refs/cardigan/experiments/C-1/W-1";
  const v1 = await commit(f.path, "v1.ts", "1\n");
  expect((await f.capture())?.ok).toBe(true);
  const v2 = await commit(f.path, "v2.ts", "2\n");
  const second = await f.capture(v1);
  expect(second).toMatchObject({ ok: true, value: { head_sha: v2, ref } });
  expect(await git(centralPath(), "rev-parse", ref)).toBe(v2);
  // Rewriting v2 away (reset to v1, new commit) does not continue v2.
  await git(f.path, "reset", "-q", "--hard", v1);
  const other = await commit(f.path, "other.ts", "x\n");
  const rewritten = await f.capture(v2);
  expect(rewritten?.ok).toBe(false);
  expect(rewritten?.ok ? "" : rewritten?.error.message).toContain(v2);
  expect(await git(centralPath(), "rev-parse", ref)).toBe(v2);
  // Back at the start with nothing new is no continuation of v2 either.
  await git(f.path, "reset", "-q", "--hard", f.result.base_sha);
  expect((await f.capture(v2))?.ok).toBe(false);
  // Another producer on the same work item starts at v2, not at mainline.
  await commit(source, "MAINLINE", "moved\n");
  const next = await placed(2, {}, "W-1");
  expect(next.result).toMatchObject({
    base_sha: v2,
    start_point: { point: v2, sha: v2 },
  });
  expect(await git(next.path, "rev-parse", "HEAD")).toBe(v2);
  const v3 = await commit(next.path, "v3.ts", "3\n");
  // Its version still counts and patches from the experiment's first start,
  // so v3's patch holds every version's changes.
  const origin = f.result.base_sha;
  const third = await next.capture(v2, origin);
  expect(third).toMatchObject({
    ok: true,
    value: { start_sha: origin, head_sha: v3, commits: 3, ref },
  });
  const patch = new TextDecoder().decode(
    third?.ok ? third.value.patch?.content : undefined,
  );
  for (const file of ["v1.ts", "v2.ts", "v3.ts"])
    expect(patch).toContain(`b/${file}`);
  expect(patch).not.toContain("other.ts");
  // An origin the version does not descend from is refused.
  expect((await next.capture(v2, other))?.ok).toBe(false);
});
