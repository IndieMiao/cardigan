import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { redactBootstrapText } from "./github-bootstrap.js";

/**
 * C-1042: the progress record of `cardigan project new`, one file per project
 * below the data directory. The command writes it after every step; a rerun
 * reads it and continues at the first unfinished step. The Workbench page
 * (C-1043) shows the same record. It never holds a secret (names, paths,
 * numbers and redacted reasons only) and is written 0600 anyway.
 */

export const PROJECT_NEW_STEPS = [
  { key: "project", label: "建项目、登记代号" },
  { key: "setup", label: "角色和项目偏好" },
  { key: "github", label: "GitHub 仓库、部署密钥和检查工作流" },
  { key: "app", label: "GitHub App 覆盖仓库" },
  { key: "clone", label: "仓库克隆到主机" },
  { key: "repo", label: "登记仓库和基线" },
  { key: "merge_gate", label: "合并闸门" },
  { key: "employees", label: "员工加上本项目" },
  { key: "standing", label: "建常驻 PM Office、PM Ops、主机运维" },
  { key: "start", label: "启动常驻会话" },
  // C-1045: kickoff before doctor, so doctor sees step 11 done.
  { key: "kickoff", label: "开工需求卡" },
  { key: "doctor", label: "project doctor" },
] as const;
export type ProjectNewStep = (typeof PROJECT_NEW_STEPS)[number]["key"];

export interface ProjectNewStepRecord {
  readonly status: "done" | "failed" | "waiting";
  readonly at: string;
  /** What was done, or why it stopped (redacted). */
  readonly message: string;
}

export interface ProjectNewState {
  readonly version: 1;
  readonly project: string;
  /** The inputs of the first run; a rerun continues with these. */
  readonly input: {
    readonly name: string;
    readonly code: string;
    readonly repo_url?: string;
    readonly template?: string;
    readonly from?: string;
    readonly app_from?: string;
    readonly path: string;
    readonly base_branch: string;
    /**
     * C-1045 staffing flags (`--employees`, `--pm-office`, `--pm-ops`,
     * `--host-ops`). They may still be added on a rerun until the staffing
     * is recorded in `outputs.staff`.
     */
    employees?: readonly string[];
    pm_office?: string;
    pm_ops?: string;
    host_ops?: string;
  };
  /** What earlier steps produced and later ones use. */
  outputs: {
    repo?: string;
    remote?: string;
    html_url?: string;
    key_file?: string;
    known_hosts_file?: string;
    checks?: "given" | "blank";
    app_executor?: string;
    installation_id?: number;
    merge_gate_executor?: string;
    employees?: readonly string[];
    /**
     * C-1045: the staffing chosen once (who joins, who holds each standing
     * seat and why); every rerun uses it unchanged.
     */
    staff?: {
      readonly add: readonly string[];
      readonly pm_office?: string;
      readonly pm_ops?: string;
      readonly host_ops?: string;
      readonly reasons: Readonly<Record<string, string>>;
    };
    pm_office?: string;
    pm_ops?: string;
    host_ops?: string;
    kickoff_card?: string;
    kickoff_entry?: string;
  };
  steps: Partial<Record<ProjectNewStep, ProjectNewStepRecord>>;
  created_at: string;
  updated_at: string;
  finished_at?: string;
}

const PROJECT = /^[a-z0-9][a-z0-9._-]*$/u;
const DIRECTORY = "project-new";

export function projectNewStatePath(project: string): string {
  if (!PROJECT.test(project)) throw new Error("项目编号无效");
  return join(DIRECTORY, `${project}.json`);
}

/**
 * A project number from its name: lowercase ASCII letters, digits and
 * hyphens, at most 40 characters; empty when the name has none of them.
 */
export function projectIdFromName(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40)
    .replace(/-+$/u, "");
}

/** The first step not done yet; undefined once everything is done. */
export function nextProjectNewStep(
  state: Pick<ProjectNewState, "steps">,
): ProjectNewStep | undefined {
  return PROJECT_NEW_STEPS.find(
    (step) => state.steps[step.key]?.status !== "done",
  )?.key;
}

async function readFileNoFollow(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

function parsed(text: string, project?: string): ProjectNewState {
  const state = JSON.parse(text) as ProjectNewState;
  if (
    state?.version !== 1 ||
    typeof state.project !== "string" ||
    !PROJECT.test(state.project) ||
    (project !== undefined && state.project !== project) ||
    typeof state.input?.name !== "string"
  )
    throw new Error("新建项目的进度文件无效");
  return state;
}

export async function readProjectNewState(
  dataDir: string,
  project: string,
): Promise<ProjectNewState | undefined> {
  const text = await readFileNoFollow(
    resolve(dataDir, projectNewStatePath(project)),
  );
  return text === undefined ? undefined : parsed(text, project);
}

/** Every progress record, oldest first; unreadable files are skipped. */
export async function listProjectNewStates(
  dataDir: string,
): Promise<ProjectNewState[]> {
  let names: string[];
  try {
    names = await readdir(resolve(dataDir, DIRECTORY));
  } catch {
    return [];
  }
  const states: ProjectNewState[] = [];
  for (const name of names.sort()) {
    const project = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!PROJECT.test(project)) continue;
    try {
      const state = await readProjectNewState(dataDir, project);
      if (state) states.push(state);
    } catch {}
  }
  return states.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

async function ensureDirectory(file: string): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entry = await lstat(dir);
  if (!entry.isDirectory()) throw new Error("进度目录不是目录");
  if ((entry.mode & 0o7777) !== 0o700) await chmod(dir, 0o700);
}

export async function writeProjectNewState(
  dataDir: string,
  state: ProjectNewState,
): Promise<void> {
  const file = resolve(dataDir, projectNewStatePath(state.project));
  await ensureDirectory(file);
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temp, file);
}

/** Record one step's outcome; reasons are redacted before they are kept. */
export function recordProjectNewStep(
  state: ProjectNewState,
  step: ProjectNewStep,
  status: ProjectNewStepRecord["status"],
  message: string,
  now: string,
): void {
  state.steps[step] = {
    status,
    at: now,
    message: redactBootstrapText(message),
  };
  state.updated_at = now;
}

/**
 * C-1049: one `cardigan project new` per project at a time. The lock file
 * sits next to the progress record and names the process holding it; a
 * second run (a terminal, or the page's 重试 after the server lost track of
 * its child) finds it held and stops before reading or changing anything.
 * A lock whose process is gone (killed, crashed) is taken over.
 */
export interface ProjectNewLockHolder {
  readonly pid: number;
  readonly since: string;
}

export type ProjectNewLock =
  | { readonly ok: true; readonly release: () => Promise<void> }
  | {
      readonly ok: false;
      readonly holder: ProjectNewLockHolder;
      /** The lock file, for a person who knows the holder is gone. */
      readonly file: string;
    };

export interface ProjectNewLockOptions {
  readonly pid?: number;
  readonly now?: () => Date;
  /** Whether a process is still there; default `kill(pid, 0)`. */
  readonly alive?: (pid: number) => boolean;
}

export function projectNewLockPath(project: string): string {
  if (!PROJECT.test(project)) throw new Error("项目编号无效");
  return join(DIRECTORY, `${project}.lock`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: there, but someone else's.
    return !(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}

interface LockRecord extends ProjectNewLockHolder {
  readonly token: string;
}

function lockRecord(text: string | undefined): LockRecord | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<LockRecord>;
    return Number.isSafeInteger(value.pid) &&
      (value.pid as number) > 0 &&
      typeof value.since === "string" &&
      typeof value.token === "string"
      ? (value as LockRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** The live holder of a project's lock, if any. */
export async function readProjectNewLock(
  dataDir: string,
  project: string,
  alive: (pid: number) => boolean = processAlive,
): Promise<ProjectNewLockHolder | undefined> {
  const held = lockRecord(
    await readFileNoFollow(resolve(dataDir, projectNewLockPath(project))).catch(
      () => undefined,
    ),
  );
  return held && alive(held.pid)
    ? { pid: held.pid, since: held.since }
    : undefined;
}

export async function acquireProjectNewLock(
  dataDir: string,
  project: string,
  options: ProjectNewLockOptions = {},
): Promise<ProjectNewLock> {
  const file = resolve(dataDir, projectNewLockPath(project));
  const alive = options.alive ?? processAlive;
  await ensureDirectory(file);
  const mine: LockRecord = {
    pid: options.pid ?? process.pid,
    since: (options.now?.() ?? new Date()).toISOString(),
    token: randomBytes(12).toString("hex"),
  };
  const release = async () => {
    const current = lockRecord(
      await readFileNoFollow(file).catch(() => undefined),
    );
    if (current?.token !== mine.token) return;
    await unlink(file).catch(() => undefined);
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    // Written whole first, then linked in: a reader never sees half a lock.
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, `${JSON.stringify(mine)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    try {
      await link(temp, file);
      return { ok: true, release };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    const text = await readFileNoFollow(file);
    if (text === undefined) continue;
    const held = lockRecord(text);
    if (held && alive(held.pid))
      return {
        ok: false,
        holder: { pid: held.pid, since: held.since },
        file,
      };
    // Stale: move it aside, and only drop it if it is still the stale one.
    const aside = `${file}.${randomBytes(6).toString("hex")}.stale`;
    try {
      await rename(file, aside);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    const moved = await readFileNoFollow(aside);
    if (moved !== text) await link(aside, file).catch(() => undefined);
    await unlink(aside).catch(() => undefined);
  }
  throw new Error(`拿不到项目 ${project} 的新建锁 ${file}`);
}
