import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitEnvironment } from "./hardening.js";

const exec = promisify(execFile);

/**
 * C-1073: the first Git that reads attributes from a given tree
 * (`GIT_ATTR_SOURCE`, `--attr-source`). A bare repository otherwise reads only
 * `$GIT_DIR/info/attributes`, so the merged trees' `.gitattributes` would not
 * apply to host merges.
 */
export const ATTR_SOURCE_MIN_GIT = "2.40";

/** Whether `git --version` output names a Git that supports `GIT_ATTR_SOURCE`. */
export function gitSupportsAttrSource(version: string): boolean {
  const match = /^git version (\d+)\.(\d+)/u.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]),
    minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 40);
}

/** Process-wide: the host runs one `git` binary. */
let probe: Promise<string> | undefined;
/** The host Git's `git --version`; a failed probe is retried next time. */
export function hostGitVersion(): Promise<string> {
  if (!probe) {
    const pending = exec("git", ["--version"], {
      env: gitEnvironment(),
      timeout: 15_000,
      killSignal: "SIGKILL",
    }).then(({ stdout }) => stdout.trim());
    probe = pending;
    pending.catch(() => {
      if (probe === pending) probe = undefined;
    });
  }
  return probe;
}
