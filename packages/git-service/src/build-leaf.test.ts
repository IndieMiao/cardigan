import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { leftoverOf, removeLeaf } from "./build-leaf.js";

/**
 * C-950 (SEN-H-261): an unregistered build leaf left holding only a `.git`
 * pointer into nothing is removed; any other content is never touched and
 * the refusal names what is left.
 */
describe.skipIf(process.platform === "win32")("build leaf removal", () => {
  let root: string, builds: string, repositories: string, build: string;
  let roots: { builds: string; repositories: string };
  const admin = () => join(repositories, "p", ".git", "worktrees");
  const pointer = (target: string) => `gitdir: ${target}\n`;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cg-build-leaf-"));
    builds = join(root, "builds");
    repositories = join(root, "repos");
    build = join(builds, "p", "A-1");
    roots = { builds, repositories };
    await mkdir(build, { recursive: true });
    await mkdir(join(repositories, "p"), { recursive: true });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  test.each([
    ["a missing registration", () => pointer(join(admin(), "A-1"))],
    ["a relative pointer", () => "gitdir: ../../../repos/p/.git/worktrees/A-1"],
    ["a target outside this repository", () => pointer(root)],
  ])(
    "a lone dangling pointer (%s) is dropped with its leaf",
    async (_, text) => {
      await writeFile(join(build, ".git"), text());
      await removeLeaf(build, roots);
      await expect(readdir(join(builds, "p"))).resolves.toEqual([]);
    },
  );

  test("an administrative directory without its back-pointer or owned by another worktree is no registration", async () => {
    await mkdir(join(admin(), "A-1"), { recursive: true });
    await writeFile(join(build, ".git"), pointer(join(admin(), "A-1")));
    await removeLeaf(build, roots);
    await mkdir(build);
    // Git names it after the basename: the review worktree of A-1 owns it.
    await writeFile(
      join(admin(), "A-1", "gitdir"),
      `${join(root, "worktrees", "p", "A-1", ".git")}\n`,
    );
    await writeFile(join(build, ".git"), pointer(join(admin(), "A-1")));
    await removeLeaf(build, roots);
    await expect(readdir(join(builds, "p"))).resolves.toEqual([]);
  });

  test("this leaf's own registration is kept", async () => {
    await mkdir(join(admin(), "A-1"), { recursive: true });
    await writeFile(join(admin(), "A-1", "gitdir"), `${join(build, ".git")}\n`);
    await writeFile(join(build, ".git"), pointer(join(admin(), "A-1")));
    await expect(removeLeaf(build, roots)).rejects.toMatchObject({
      code: "ENOTEMPTY",
      leftover: { count: 1, names: [".git"] },
    });
    expect(await readdir(build)).toEqual([".git"]);
  });

  test("other contents stay and are named, unsafe names as ?", async () => {
    const text = pointer(join(admin(), "A-1"));
    await writeFile(join(build, ".git"), text);
    for (const name of ["out.log", "a b", "c", "d", "e"])
      await writeFile(join(build, name), "x");
    await expect(removeLeaf(build, roots)).rejects.toMatchObject({
      code: "ENOTEMPTY",
      leftover: { count: 6, names: [".git", "?", "c", "d", "e"] },
    });
    expect((await readdir(build)).length).toBe(6);
    expect(await readFile(join(build, ".git"), "utf8")).toBe(text);
  });

  test("a symlink, a directory or a malformed .git is not a pointer", async () => {
    for (const make of [
      () => symlink(join(root, "gone"), join(build, ".git")),
      () => mkdir(join(build, ".git")),
      () => writeFile(join(build, ".git"), "not a pointer\n"),
      () =>
        writeFile(join(build, ".git"), `${pointer(root)}${"x".repeat(5000)}`),
    ]) {
      await make();
      await expect(removeLeaf(build, roots)).rejects.toMatchObject({
        code: "ENOTEMPTY",
      });
      expect(await readdir(build)).toEqual([".git"]);
      await rm(join(build, ".git"), { recursive: true });
    }
  });

  test("a write worktree leaf is never emptied this way", async () => {
    const worktree = join(root, "worktrees", "p", "A-1");
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, ".git"), pointer(join(admin(), "A-1")));
    await expect(removeLeaf(worktree, roots)).rejects.toMatchObject({
      code: "ENOTEMPTY",
    });
    expect(await readdir(worktree)).toEqual([".git"]);
  });

  test("an empty or missing leaf behaves as rmdir", async () => {
    await removeLeaf(build, roots);
    await expect(removeLeaf(build, roots)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("leftoverOf caps the names at five in sorted order", () => {
    expect(leftoverOf(["z", "y", "x", "w", "v", "u"])).toEqual({
      count: 6,
      names: ["u", "v", "w", "x", "y"],
    });
  });
});
