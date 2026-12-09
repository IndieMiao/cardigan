import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * C-950: what a refused removal left in a leaf, for the cleanup diagnosis.
 * Only names made of `[A-Za-z0-9._-]` (at most 64 characters) are shown;
 * any other name becomes `?`. The worker helper reports the same shape
 * (`worker_git_entries=`), so both paths read alike.
 */
export interface LeafLeftover {
  readonly count: number;
  readonly names: readonly string[];
}
export const LEFTOVER_NAMES = 5;
export const leftoverName = (name: string) =>
  /^[A-Za-z0-9._-]{1,64}$/u.test(name) ? name : "?";
export function leftoverOf(entries: readonly string[]): LeafLeftover {
  return {
    count: entries.length,
    names: [...entries].sort().slice(0, LEFTOVER_NAMES).map(leftoverName),
  };
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const POINTER_MAX = 4096;

/**
 * A small regular file of this account (never through a symlink) with one
 * `<prefix><path>` line: its path, `null` when the file is missing, or
 * `undefined` when it is anything else.
 */
async function pathLine(
  file: string,
  prefix: string,
): Promise<string | null | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return code(error) === "ENOENT" || code(error) === "ENOTDIR"
      ? null
      : undefined;
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > POINTER_MAX)
      return undefined;
    if (process.getuid !== undefined && info.uid !== process.getuid())
      return undefined;
    text = await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
  if (!text.startsWith(prefix)) return undefined;
  const line = /^([^\n\0]+)\n?$/u.exec(text.slice(prefix.length))?.[1];
  return line ?? undefined;
}
const real = (path: string) => realpath(path).catch(() => resolve(path));

/**
 * C-950: whether `<leaf>/.git` is the only entry of an unregistered build
 * leaf and points at nothing this repository has registered for the leaf:
 * a small regular `gitdir: <path>` file whose target is missing, lies
 * outside `<repository>/.git/worktrees`, or is an administrative directory
 * whose own `gitdir` back-pointer is missing or names another worktree (Git
 * names it after the leaf's basename, so a review worktree of the same
 * Assignment may own it). Anything unreadable is never guessed dangling.
 */
export async function danglingGitPointer(
  leaf: string,
  repository: string,
): Promise<boolean> {
  const entries = await readdir(leaf);
  if (entries.length !== 1 || entries[0] !== ".git") return false;
  const pointer = await pathLine(join(leaf, ".git"), "gitdir: ");
  if (!pointer) return false;
  const target = resolve(leaf, pointer);
  try {
    await lstat(target);
  } catch (error) {
    return code(error) === "ENOENT" || code(error) === "ENOTDIR";
  }
  const inside = relative(
    await real(join(repository, ".git", "worktrees")),
    await real(target),
  );
  if (
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${sep}`) ||
    isAbsolute(inside)
  )
    return true;
  const back = await pathLine(join(target, "gitdir"), "");
  if (back === null) return true;
  if (back === undefined) return false;
  return (await real(dirname(resolve(target, back)))) !== (await real(leaf));
}

/**
 * The local `removeEmpty`: remove an empty leaf and never recurse. C-950: a
 * build leaf (`<builds>/<project>/<A-n>`) whose only entry is a dangling
 * `.git` pointer counts as empty. A non-empty leaf fails with its errno and
 * a `leftover` property naming what is left.
 */
export async function removeLeaf(
  path: string,
  roots: { readonly builds: string; readonly repositories: string },
): Promise<void> {
  const project = dirname(path);
  if (dirname(project) === roots.builds) {
    const repository = join(
      roots.repositories,
      relative(roots.builds, project),
    );
    if (await danglingGitPointer(path, repository).catch(() => false))
      await unlink(join(path, ".git")).catch((error) => {
        if (code(error) !== "ENOENT") throw error;
      });
  }
  try {
    await rmdir(path);
  } catch (error) {
    if (code(error) === "ENOTEMPTY" || code(error) === "EEXIST") {
      const entries = await readdir(path).catch(() => undefined);
      if (entries !== undefined)
        Object.assign(error as object, { leftover: leftoverOf(entries) });
    }
    throw error;
  }
}
