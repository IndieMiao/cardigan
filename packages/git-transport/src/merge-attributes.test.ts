import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MergePlan } from "@cardigan/domain";
import {
  CentralRepositoryService,
  PrecheckMergeConflict,
} from "@cardigan/git-service";
import { afterEach, beforeEach, expect, test } from "vitest";
import { centralFixture, git } from "../test-support/git.js";
import { gitSupportsAttrSource } from "./attributes.js";
import { CentralGitTransport } from "./central.js";

/**
 * C-1073: host merges run `merge-tree` in the bare center, which reads no
 * tree's `.gitattributes`. They take the rules from ours (the baseline), the
 * same way for trial, precheck candidate and final merge.
 */
let f: Awaited<ReturnType<typeof centralFixture>>, repo: string, work: string;
beforeEach(async () => {
  f = await centralFixture();
  repo = await f.central.ensureCentral(f.project);
  work = join(f.root, "work");
  await git(f.root, "clone", "-q", f.source, work);
  // Git 2.42–2.45 read a bare repository's HEAD tree by default; later and
  // earlier versions read none. An unborn HEAD gives the later behaviour.
  await git(repo, "symbolic-ref", "HEAD", "refs/heads/unborn");
});
afterEach(() => f.close());

/** Commit on top of `from` in the work clone and fetch it into the center. */
async function commitOn(
  from: string,
  name: string,
  files: Record<string, string | ((old: string) => string)>,
) {
  await git(work, "switch", "-q", "--detach", from);
  for (const [path, body] of Object.entries(files)) {
    const file = join(work, path);
    const old = await readFile(file, "utf8").catch(() => "");
    await writeFile(file, typeof body === "function" ? body(old) : body);
  }
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", name);
  const sha = await git(work, "rev-parse", "HEAD");
  await f.transport.fetchRefs(repo, work, [
    `+${sha}:refs/cardigan/candidates/A-1/${sha}`,
  ]);
  return sha;
}
/** A baseline commit on main in the center. */
async function baseline(files: Record<string, string>) {
  const sha = await commitOn(f.initial, "baseline", files);
  await git(repo, "update-ref", "refs/heads/main", sha, f.initial);
  return sha;
}
const append = (line: string) => (old: string) => `${old}${line}\n`;
async function deliver(
  id: string,
  base: string,
  files: Parameters<typeof commitOn>[2],
) {
  const sha = await commitOn(base, id, files);
  await f.central.pinDelivery(f.project, id, sha);
  await f.central.createRef(repo, `refs/cardigan/prechecks/A-1/${sha}`, sha);
  return sha;
}
const plan = (
  completion: string,
  ...deliveries: [string, string][]
): MergePlan => ({
  card_id: "C-1" as never,
  title: "Fixture card",
  base_branch: "main",
  completion_id: completion as never,
  deliveries: deliveries.map(([delivery_id, sha], index) => ({
    delivery_id: delivery_id as never,
    work_item_id: `W-${index + 1}` as never,
    sha,
  })),
});
const status = (rev: string) => git(repo, "show", `${rev}:STATUS.md`);
const union = {
  ".gitattributes": "/STATUS.md merge=union\n",
  "STATUS.md": "baseline\n",
};

test("union rules on the baseline keep both cards' lines in trial, precheck, candidate and final merge", async () => {
  const base = await baseline(union);
  const one = await deliver("D-1", base, { "STATUS.md": append("card one") });
  const two = await deliver("D-2", base, { "STATUS.md": append("card two") });

  // Both cards stacked in one batch from the same baseline.
  const batch = await f.central.prepareMerge(
    f.project,
    plan("D-98", ["D-1", one], ["D-2", two]),
  );
  expect(batch.status).toBe("candidate");

  const first = await f.central.mergeIntoBase(
    f.project,
    plan("D-97", ["D-1", one]),
  );
  expect(first.status).toBe("merged");
  const main = await git(repo, "rev-parse", "refs/heads/main");

  expect(await f.central.trialMerge(f.project, main, two)).toEqual([]);
  const precheck = await f.central.preparePrecheck(
    f.project,
    "A-1",
    two,
    "attr",
  );
  const candidate = await f.central.prepareMerge(
    f.project,
    plan("D-99", ["D-2", two]),
  );
  if (candidate.status !== "candidate") throw new Error("No candidate");
  expect(candidate.tree_sha).toBe(precheck.tree_sha);
  const final = await f.central.mergeIntoBase(
    f.project,
    plan("D-99", ["D-2", two]),
  );
  expect(final).toMatchObject({ status: "merged" });
  const merged = await git(repo, "rev-parse", "refs/heads/main");
  expect(await git(repo, "rev-parse", `${merged}^{tree}`)).toBe(
    candidate.tree_sha,
  );
  expect(await status(merged)).toBe("baseline\ncard one\ncard two");
  if (batch.status === "candidate")
    expect(batch.tree_sha).toBe(candidate.tree_sha);
});

test("a Git older than 2.40 keeps the previous behaviour and warns once", async () => {
  const warnings: string[] = [];
  const transport = new CentralGitTransport({
    dataDir: f.dataDir,
    gitVersion: "git version 2.39.5",
    onWarning: (message) => warnings.push(message),
  });
  const central = new CentralRepositoryService(transport, {
    dataDir: f.dataDir,
  });
  const base = await baseline(union);
  const one = await deliver("D-1", base, { "STATUS.md": append("card one") });
  const two = await deliver("D-2", base, { "STATUS.md": append("card two") });
  expect(
    await central.mergeIntoBase(f.project, plan("D-97", ["D-1", one])),
  ).toMatchObject({
    status: "merged",
  });
  const main = await git(repo, "rev-parse", "refs/heads/main");
  expect(await central.trialMerge(f.project, main, two)).toEqual(["STATUS.md"]);
  await expect(
    central.preparePrecheck(f.project, "A-1", two, "old-git"),
  ).rejects.toBeInstanceOf(PrecheckMergeConflict);
  expect(
    await central.mergeIntoBase(f.project, plan("D-99", ["D-2", two])),
  ).toEqual({
    status: "conflicted",
    delivery_id: "D-2",
    files: ["STATUS.md"],
  });
  expect(warnings).toEqual([
    "Host git version 2.39.5 is older than 2.40: central merges ignore the baseline's .gitattributes (merge=union etc.)",
  ]);
});

test("a delivery's own .gitattributes does not change how its merge resolves", async () => {
  const base = await baseline({ "STATUS.md": "baseline\n" });
  const one = await deliver("D-1", base, { "STATUS.md": append("card one") });
  const two = await deliver("D-2", base, {
    ".gitattributes": "/STATUS.md merge=union\n",
    "STATUS.md": append("card two"),
  });
  expect(
    await f.central.mergeIntoBase(f.project, plan("D-97", ["D-1", one])),
  ).toMatchObject({
    status: "merged",
  });
  const main = await git(repo, "rev-parse", "refs/heads/main");
  expect(await f.central.trialMerge(f.project, main, two)).toEqual([
    "STATUS.md",
  ]);
  expect(
    await f.central.mergeIntoBase(f.project, plan("D-99", ["D-2", two])),
  ).toMatchObject({
    status: "conflicted",
    files: ["STATUS.md"],
  });
});

test("the central repository's info/attributes still overrides the baseline", async () => {
  const base = await baseline(union);
  await writeFile(join(repo, "info", "attributes"), "/STATUS.md -merge\n");
  const one = await deliver("D-1", base, { "STATUS.md": append("card one") });
  const two = await deliver("D-2", base, { "STATUS.md": append("card two") });
  await f.central.mergeIntoBase(f.project, plan("D-97", ["D-1", one]));
  const main = await git(repo, "rev-parse", "refs/heads/main");
  expect(await f.central.trialMerge(f.project, main, two)).toEqual([
    "STATUS.md",
  ]);
});

test("attribute source support starts at Git 2.40", () => {
  expect(gitSupportsAttrSource("git version 2.39.5")).toBe(false);
  expect(gitSupportsAttrSource("git version 1.99.0")).toBe(false);
  expect(gitSupportsAttrSource("git version 2.40.0")).toBe(true);
  expect(gitSupportsAttrSource("git version 2.47.1\n")).toBe(true);
  expect(gitSupportsAttrSource("git version 2.45.2.windows.1")).toBe(true);
  expect(gitSupportsAttrSource("git version 3.0.0")).toBe(true);
  expect(gitSupportsAttrSource("")).toBe(false);
  expect(gitSupportsAttrSource("not git")).toBe(false);
});
