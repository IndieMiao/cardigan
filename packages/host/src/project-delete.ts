import { lstat, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  agentProcessCommand,
  type ExecutionConfig,
} from "@cardigan/runtime-herdr";
import { bootstrapPaths } from "./github-bootstrap.js";
import { projectNewStatePath } from "./project-new.js";
import {
  executeRunDirCommand,
  type RunDirCommand,
} from "./run-dir-retention.js";

/**
 * C-1046: the control host's files and directories of one project, removed
 * by `cardigan project delete` once its database rows are gone. Remote
 * workers keep theirs; their machine rows go with the project.
 */

const PROJECT = /^[a-z0-9][a-z0-9._-]*$/u;
/** Per-project areas below the Agent root (`/srv/cardigan-agent`). */
export const AGENT_PROJECT_AREAS = [
  "runs",
  "repos",
  "worktrees",
  "builds",
  "inputs",
  "checks",
] as const;

/** Paths below the data directory, relative to it. */
export function projectDataPaths(project: string): string[] {
  if (!PROJECT.test(project)) throw new Error("项目编号无效");
  const bootstrap = bootstrapPaths(project);
  return [
    projectNewStatePath(project),
    bootstrap.state,
    bootstrap.keyFile,
    `${bootstrap.keyFile}.pub`,
    bootstrap.knownHostsFile,
    join("merge-gate", "logs", project),
    join("central", `${project}.git`),
    join("runs", project),
    // `project new` clones here unless told otherwise.
    join("repos", project),
    ...AGENT_PROJECT_AREAS.filter((area) => area !== "runs").map((area) =>
      join("agent", area, project),
    ),
    join("cleanup", project),
    join("locks", `repo-${project}.lock`),
    join("locks", `maintenance-${project}.lock`),
  ];
}

/** The project's directories below the Agent root; none in local mode. */
export function agentProjectPaths(
  execution: ExecutionConfig,
  project: string,
): string[] {
  if (!PROJECT.test(project)) throw new Error("项目编号无效");
  return execution.mode === "agent-ssh"
    ? AGENT_PROJECT_AREAS.map((area) =>
        join(execution.agentRoot, area, project),
      )
    : [];
}

export interface ProjectFileRemoval {
  readonly removed: readonly string[];
  /** Still there, with the reason (permission, busy, ...). */
  readonly left: readonly { readonly path: string; readonly reason: string }[];
}

const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return (
    part !== "" &&
    !part.startsWith(`..${sep}`) &&
    part !== ".." &&
    !isAbsolute(part)
  );
};

async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The paths of `projectDataPaths` (plus `extra`) that exist now, absolute. */
export async function existingProjectPaths(
  dataDir: string,
  project: string,
  options: {
    readonly extra?: readonly string[];
    readonly execution?: ExecutionConfig;
  } = {},
): Promise<string[]> {
  const root = resolve(dataDir);
  const candidates = [
    ...new Set([
      ...[...projectDataPaths(project), ...(options.extra ?? [])].map((path) =>
        resolve(root, path),
      ),
      ...(options.execution
        ? agentProjectPaths(options.execution, project)
        : []),
    ]),
  ];
  const found: string[] = [];
  for (const path of candidates) if (await present(path)) found.push(path);
  return found;
}

/**
 * Remove the project's paths. Below the Agent root the Agent account first
 * removes what it wrote (as run directory retention does), then the host
 * removes the rest. A path outside the data directory or the Agent root is
 * never touched. Nothing here throws for a single path: what stays is
 * reported with its reason.
 */
export async function removeProjectPaths(input: {
  readonly dataDir: string;
  readonly project: string;
  readonly paths: readonly string[];
  readonly execution?: ExecutionConfig;
  readonly run?: RunDirCommand;
  readonly agentCommand?: typeof agentProcessCommand;
}): Promise<ProjectFileRemoval> {
  const dataDir = resolve(input.dataDir);
  const agentRoot =
    input.execution?.mode === "agent-ssh"
      ? resolve(input.execution.agentRoot)
      : undefined;
  const removed: string[] = [];
  const left: { path: string; reason: string }[] = [];
  const allowed = (path: string) =>
    inside(dataDir, path) ||
    (agentRoot !== undefined && inside(agentRoot, path));
  const agentPaths = agentRoot
    ? input.paths.filter((path) => inside(agentRoot, path))
    : [];
  if (agentPaths.length && input.execution?.mode === "agent-ssh") {
    try {
      const command = await (input.agentCommand ?? agentProcessCommand)(
        input.execution,
        [
          input.execution.fileHelper?.python ?? "/usr/bin/python3",
          "-I",
          "-B",
          "-c",
          AGENT_REMOVER,
        ],
      );
      await (input.run ?? executeRunDirCommand)(
        command.file,
        command.args,
        JSON.stringify({ root: agentRoot, paths: agentPaths }),
        120_000,
      );
    } catch {
      // The host pass below reports whatever the Agent account left.
    }
  }
  for (const path of input.paths) {
    if (!allowed(path)) {
      left.push({ path, reason: "不在数据目录或 Agent 根目录下，没有动" });
      continue;
    }
    try {
      if (!(await present(path))) {
        removed.push(path);
        continue;
      }
      // Below the Agent root the Agent account could swap a parent for a
      // link out of it: only a parent that is really where it is named goes.
      const root =
        agentRoot !== undefined && inside(agentRoot, path)
          ? agentRoot
          : dataDir;
      const parent = dirname(path);
      if (
        (await realpath(parent)) !==
        resolve(await realpath(root), relative(root, parent))
      ) {
        left.push({ path, reason: "上级目录是链接，没有动" });
        continue;
      }
      // A link is removed itself; rm never follows it.
      await rm(path, { recursive: true, force: true, maxRetries: 2 });
      removed.push(path);
    } catch (error) {
      left.push({
        path,
        reason: (error as NodeJS.ErrnoException).code ?? "删除失败",
      });
    }
  }
  return { removed, left };
}

/** Runs as the Agent account: remove each named path below the root. */
const AGENT_REMOVER = `
import json, os, shutil, sys
request = json.load(sys.stdin)
root = os.path.realpath(request["root"])
for path in request["paths"]:
    parent = os.path.realpath(os.path.dirname(path))
    if os.path.commonpath([root, parent]) != root or parent == root:
        continue
    try:
        if os.path.islink(path) or not os.path.isdir(path):
            os.unlink(path)
        else:
            shutil.rmtree(path, ignore_errors=True)
    except OSError:
        pass
print(json.dumps({"ok": True}))
`;
