import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

/** C-892: read-only view of a project's base clone handed to a PM session. */
export interface RepositoryMirror {
  /** `<repositoriesRoot>/<project>/.git` on the machine the session runs on. */
  readonly git_dir: string;
  /** Full baseline ref inside that clone, e.g. `refs/remotes/origin/main`. */
  readonly ref: string;
}

const BRANCH = /^(?!\/|.*\/\/|.*\/$|.*\.\.|.*@\{)[A-Za-z0-9._/-]+$/u;

async function isPlainDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function refExists(gitDir: string, ref: string) {
  try {
    if ((await lstat(join(gitDir, ref))).isFile()) return true;
  } catch {
    // Not a loose ref; it may still be packed.
  }
  let packed: string;
  try {
    packed = await readFile(join(gitDir, "packed-refs"), "utf8");
  } catch {
    return false;
  }
  return packed
    .split("\n")
    .some(
      (line) => /^[0-9a-f]{40,64} /u.test(line) && line.endsWith(` ${ref}`),
    );
}

/**
 * The base clone a PM session without a worktree may read on this machine.
 * Undefined when the clone or its baseline ref is not here: the session then
 * gets no variables and writes "未核" instead of guessing. Only reads the
 * filesystem; never runs Git in the Agent repository (§12.2).
 */
export async function repositoryMirrorFor(
  repositoriesRoot: string,
  project: string,
  baseBranch: string,
): Promise<RepositoryMirror | undefined> {
  if (!BRANCH.test(baseBranch)) return undefined;
  const clone = join(repositoriesRoot, project);
  const gitDir = join(clone, ".git");
  if (!(await isPlainDirectory(clone)) || !(await isPlainDirectory(gitDir)))
    return undefined;
  const ref = `refs/remotes/origin/${baseBranch}`;
  return (await refExists(gitDir, ref)) ? { git_dir: gitDir, ref } : undefined;
}
