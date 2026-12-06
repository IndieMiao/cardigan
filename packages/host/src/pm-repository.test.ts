import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { repositoryMirrorFor } from "./pm-repository.js";

const SHA = "9c8ec0770000000000000000000000000000beef";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cg-pm-repository-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("C-892: a loose baseline ref in the project's base clone is offered", async () => {
  const gitDir = join(root, "p-demo", ".git");
  await mkdir(join(gitDir, "refs", "remotes", "origin", "integration"), {
    recursive: true,
  });
  await writeFile(
    join(gitDir, "refs", "remotes", "origin", "integration", "farm"),
    `${SHA}\n`,
  );
  expect(await repositoryMirrorFor(root, "p-demo", "integration/farm")).toEqual(
    { git_dir: gitDir, ref: "refs/remotes/origin/integration/farm" },
  );
});

test("C-892: a packed baseline ref is offered; another branch's line is not enough", async () => {
  const gitDir = join(root, "p-demo", ".git");
  await mkdir(gitDir, { recursive: true });
  await writeFile(
    join(gitDir, "packed-refs"),
    `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/remotes/origin/main\n${SHA} refs/remotes/origin/feat/main\n`,
  );
  expect(await repositoryMirrorFor(root, "p-demo", "main")).toEqual({
    git_dir: gitDir,
    ref: "refs/remotes/origin/main",
  });
  expect(await repositoryMirrorFor(root, "p-demo", "dev")).toBeUndefined();
  expect(await repositoryMirrorFor(root, "p-demo", "feat")).toBeUndefined();
});

test("C-892: no clone, a symlinked clone or an unsafe branch name offers nothing", async () => {
  expect(await repositoryMirrorFor(root, "p-demo", "main")).toBeUndefined();
  const elsewhere = join(root, "elsewhere");
  await mkdir(join(elsewhere, ".git", "refs", "remotes", "origin"), {
    recursive: true,
  });
  await writeFile(
    join(elsewhere, ".git", "refs", "remotes", "origin", "main"),
    `${SHA}\n`,
  );
  await symlink(elsewhere, join(root, "p-demo"));
  expect(await repositoryMirrorFor(root, "p-demo", "main")).toBeUndefined();
  expect(
    await repositoryMirrorFor(root, "elsewhere", "../../HEAD"),
  ).toBeUndefined();
  expect(await repositoryMirrorFor(root, "elsewhere", "main")).toBeDefined();
});
