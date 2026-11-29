import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MergeBatch, MergePlan } from "@cardigan/domain";
import { afterEach, beforeEach, expect, test } from "vitest";
import { centralFixture, git } from "../test-support/git.js";

/**
 * C-854 (SEN-C-238): a card with several product deliveries becomes one
 * merge commit per card in a batch, with at most two parents, whatever the
 * ancestry between its deliveries.
 */
let f: Awaited<ReturnType<typeof centralFixture>>, repo: string, work: string;
beforeEach(async () => {
  f = await centralFixture();
  repo = await f.central.ensureCentral(f.project);
  work = join(f.root, "work");
  await git(f.root, "clone", "-q", f.source, work);
});
afterEach(() => f.close());

/** A delivery commit adding `file` on top of `from`, pinned in the center. */
async function deliver(id: string, from: string, file: string) {
  await git(work, "switch", "-q", "--detach", from);
  await writeFile(join(work, file), `${id}\n`);
  await git(work, "add", file);
  await git(work, "commit", "-q", "-m", `${id} ${file}`);
  const sha = await git(work, "rev-parse", "HEAD");
  await f.transport.fetchRefs(repo, work, [`+HEAD:refs/cardigan/test/${id}`]);
  await f.central.pinDelivery(f.project, id, sha);
  return sha;
}
const plan = (
  card: string,
  deliveries: readonly [string, string][],
): MergePlan => ({
  card_id: card as never,
  title: `${card} fixture`,
  base_branch: "main",
  completion_id: `D-9${card.slice(2)}` as never,
  deliveries: deliveries.map(([delivery_id, sha], i) => ({
    delivery_id: delivery_id as never,
    work_item_id: `W-${i + 1}` as never,
    sha,
  })),
});
const parents = async (sha: string) =>
  (await git(repo, "rev-list", "--parents", "-n", "1", sha))
    .split(" ")
    .slice(1);
const files = async (sha: string) =>
  (await git(repo, "ls-tree", "--name-only", sha)).split("\n").sort();

test.each([
  ["the later delivery first (SEN-C-238)", true],
  ["the earlier delivery first", false],
])(
  "C-854: a delivery the other was built on adds no parent (%s)",
  async (_name, laterFirst) => {
    const earlier = await deliver("D-1", f.initial, "earlier.txt");
    const later = await deliver("D-2", earlier, "later.txt");
    const pair: [string, string][] = [
      ["D-2", later],
      ["D-1", earlier],
    ];
    const prepared = await f.central.prepareBatch(f.project, [
      plan("C-1", laterFirst ? pair : [...pair].reverse()),
    ]);
    expect(prepared.conflicts).toEqual([]);
    const [member] = prepared.members;
    if (!member) throw new Error("Missing batch member");
    // One commit for the card: first parent the baseline, then the newest.
    expect(await parents(member.merge_sha)).toEqual([f.initial, later]);
    expect(await files(member.merge_sha)).toEqual([
      "earlier.txt",
      "file",
      "later.txt",
    ]);
    expect(await git(repo, "rev-parse", `${member.merge_sha}^{tree}`)).toBe(
      member.tree_sha,
    );
  },
);

test("C-854: independent deliveries keep two parents and one first parent per card, and the batch pins", async () => {
  const one = await deliver("D-1", f.initial, "one.txt");
  const two = await deliver("D-2", f.initial, "two.txt");
  const plain = await deliver("D-3", f.initial, "plain.txt");
  const prepared = await f.central.prepareBatch(f.project, [
    plan("C-1", [
      ["D-1", one],
      ["D-2", two],
    ]),
    plan("C-2", [["D-3", plain]]),
  ]);
  const [first, second] = prepared.members;
  if (!first || !second) throw new Error("Missing batch members");
  const [base, side, ...extra] = await parents(first.merge_sha);
  expect(base).toBe(f.initial);
  expect(extra).toEqual([]);
  // The side parent is the per-delivery merge chain holding both deliveries.
  for (const sha of [one, two])
    await expect(
      git(repo, "merge-base", "--is-ancestor", sha, side ?? ""),
    ).resolves.toBe("");
  expect(await files(first.merge_sha)).toEqual(["file", "one.txt", "two.txt"]);
  // A single delivery keeps the direct two-parent shape.
  expect(await parents(second.merge_sha)).toEqual([first.merge_sha, plain]);
  // Each card is exactly one first-parent step on the batch chain.
  expect(
    await git(
      repo,
      "rev-list",
      "--first-parent",
      `${f.initial}..${second.merge_sha}`,
    ),
  ).toBe([second.merge_sha, first.merge_sha].join("\n"));
  const batch = {
    id: "MB-1",
    base_sha: prepared.base_sha,
    members: prepared.members,
    final_sha: second.merge_sha,
    final_tree_sha: second.tree_sha,
  } as unknown as MergeBatch;
  await expect(f.central.pinBatch(f.project, batch)).resolves.toBeUndefined();
});
