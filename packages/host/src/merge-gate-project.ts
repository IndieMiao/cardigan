import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { Document, parseDocument } from "yaml";
import type { LiveProject } from "./live-config.js";
import {
  loadMergeGateConfig,
  mergeGateConfigPath,
  readTrustedConfigFile,
} from "./merge-gate-config.js";
import { validExecutorName, validGithubRepo } from "./merge-gate-executors.js";

/**
 * C-1040: write a new project's merge gate section and its own GitHub
 * executor into merge-gate.yaml, following
 * docs/templates/merge-gate-github-executor.yaml. The candidate file is
 * validated with the server's loader first; if it brings any new error the
 * file is left untouched and the loader's messages are returned. A running
 * server picks the written section up without a restart (live-config.ts).
 */
export interface GithubAppIdentity {
  readonly appId: number;
  readonly installationId: number;
  /** Relative to the data directory, like every credential path. */
  readonly privateKeyFile: string;
  readonly botLogin: string;
}
export interface MergeGateProjectInput {
  readonly project: string;
  /** `owner/repo` on GitHub. */
  readonly repo: string;
  readonly dataDir: string;
  /** Registered projects, as the server validates the file against them. */
  readonly projects: readonly LiveProject[];
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to `github-actions-<project>`. */
  readonly executor?: string;
  /** Explicit App identity; otherwise copied from `appFrom` or the only one in use. */
  readonly app?: GithubAppIdentity;
  /** Existing GitHub executor whose App identity the new one shares. */
  readonly appFrom?: string;
  /** Deploy key route that pushes the central baseline to GitHub. */
  readonly push?: { readonly keyFile: string; readonly knownHostsFile: string };
  readonly workflow?: string;
}
export type MergeGateProjectResult =
  | {
      readonly status: "written";
      readonly file: string;
      readonly executor: string;
    }
  | { readonly status: "invalid"; readonly errors: readonly string[] };

export const MERGE_GATE_TEMPLATE_WORKFLOW =
  ".github/workflows/cardigan-check.yml";
const CHECK_NAMES = ["install", "build", "test", "lint", "deps", "e2e"];
/** Keep in step with docs/templates/merge-gate-github-executor.yaml (tested). */
export function githubProjectTemplate(input: {
  readonly repo: string;
  readonly executor: string;
  readonly app: GithubAppIdentity;
  readonly push?: MergeGateProjectInput["push"];
  readonly workflow?: string;
}) {
  return {
    project: {
      executor: input.executor,
      ...(input.push
        ? {
            push: {
              remote: `git@github.com:${input.repo}.git`,
              key_file: input.push.keyFile,
              known_hosts_file: input.push.knownHostsFile,
            },
          }
        : {}),
      checks: CHECK_NAMES.map((name) => ({ name, run: "true" })),
    },
    executor: {
      type: "github",
      repo: input.repo,
      workflow: input.workflow ?? MERGE_GATE_TEMPLATE_WORKFLOW,
      app_id: input.app.appId,
      installation_id: input.app.installationId,
      private_key_file: input.app.privateKeyFile,
      bot_login: input.app.botLogin,
      max_concurrent: 2,
      step_contract: {
        steps: [
          "Checkout candidate",
          "Verify candidate identity",
          "Setup Node",
          ...CHECK_NAMES,
        ],
        post_steps: ["Post Setup Node", "Post Checkout candidate"],
      },
    },
  };
}

/** `github-actions-<project>`, shortened to a valid executor name. */
export function defaultGithubExecutorName(project: string): string {
  const slug = project.replace(/[^a-z0-9_-]/gu, "-");
  const full = `github-actions-${slug}`;
  return validExecutorName(full) ? full : `gh-${slug}`.slice(0, 32);
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const appOf = (raw: unknown): GithubAppIdentity | undefined =>
  object(raw) &&
  raw.type === "github" &&
  typeof raw.app_id === "number" &&
  typeof raw.installation_id === "number" &&
  typeof raw.private_key_file === "string" &&
  typeof raw.bot_login === "string"
    ? {
        appId: raw.app_id,
        installationId: raw.installation_id,
        privateKeyFile: raw.private_key_file,
        botLogin: raw.bot_login,
      }
    : undefined;

function resolveApp(
  input: MergeGateProjectInput,
  executors: Record<string, unknown>,
): GithubAppIdentity | string {
  if (input.app) return input.app;
  if (input.appFrom !== undefined)
    return (
      appOf(executors[input.appFrom]) ??
      `merge-gate.yaml 里没有名为 ${input.appFrom} 的 GitHub 执行器`
    );
  const apps = new Map<string, GithubAppIdentity>();
  for (const raw of Object.values(executors)) {
    const app = appOf(raw);
    if (app) apps.set(JSON.stringify(app), app);
  }
  const [only, ...more] = apps.values();
  return only && !more.length
    ? only
    : `merge-gate.yaml 里有 ${apps.size} 套 GitHub App 身份，无法自动选择；请指定要沿用的执行器或 App 编号、安装编号、私钥文件和机器人身份`;
}

/** A GitHub executor's App identity, by executor name. */
export interface NamedGithubApp extends GithubAppIdentity {
  readonly executor: string;
}

/**
 * C-1042: the GitHub App identities merge-gate.yaml already uses, so a new
 * project can share one without anyone copying its numbers. A file that
 * cannot be read safely or parsed yields none.
 */
export async function githubAppIdentities(
  input: {
    readonly configDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<readonly NamedGithubApp[]> {
  let source: string | undefined;
  try {
    source = await readTrustedConfigFile(mergeGateConfigPath(input));
  } catch {
    return [];
  }
  if (source === undefined) return [];
  const document = parseDocument(source, { uniqueKeys: true, strict: true });
  if (document.errors.length) return [];
  const raw: unknown = document.toJS({ maxAliasCount: 0 });
  const executors = object(raw) && object(raw.executors) ? raw.executors : {};
  return Object.entries(executors).flatMap(([executor, entry]) => {
    const app = appOf(entry);
    return app ? [{ executor, ...app }] : [];
  });
}

export async function addMergeGateProject(
  input: MergeGateProjectInput,
): Promise<MergeGateProjectResult> {
  const invalid = (...errors: string[]): MergeGateProjectResult => ({
    status: "invalid",
    errors,
  });
  const file = mergeGateConfigPath(input);
  if (!validGithubRepo(input.repo))
    return invalid(`仓库须写成 owner/repo：${JSON.stringify(input.repo)}`);
  const executor = input.executor ?? defaultGithubExecutorName(input.project);
  if (!validExecutorName(executor))
    return invalid(`执行器名称无效：${JSON.stringify(executor)}`);
  let source: string | undefined;
  try {
    source = await readTrustedConfigFile(file);
  } catch {
    return invalid("无法安全读取 merge-gate.yaml，未写入");
  }
  const document =
    source === undefined
      ? new Document({ projects: {}, executors: {} })
      : parseDocument(source, { uniqueKeys: true, strict: true });
  if (document.errors.length || document.warnings.length)
    return invalid("merge-gate.yaml 语法无效，未写入");
  const raw: unknown = document.toJS({ maxAliasCount: 0 });
  if (!object(raw) || (raw.projects !== undefined && !object(raw.projects)))
    return invalid("merge-gate.yaml 顶层不是 projects 映射，未写入");
  const executors = object(raw.executors) ? raw.executors : {};
  if (object(raw.projects) && input.project in raw.projects)
    return invalid(
      `merge-gate.yaml 已有项目 ${input.project} 的段落，不覆盖；要改请手工编辑并重启 server`,
    );
  if (executor in executors)
    return invalid(`merge-gate.yaml 已有执行器 ${executor}，不覆盖`);
  const app = resolveApp(input, executors);
  if (typeof app === "string") return invalid(app);
  const section = githubProjectTemplate({
    repo: input.repo,
    executor,
    app,
    ...(input.push ? { push: input.push } : {}),
    ...(input.workflow ? { workflow: input.workflow } : {}),
  });
  if (!object(raw.projects)) document.set("projects", {});
  document.setIn(["projects", input.project], section.project);
  if (!object(raw.executors)) document.set("executors", {});
  document.setIn(["executors", executor], section.executor);
  const text = document.toString();
  const validate = (candidate: string | null) =>
    loadMergeGateConfig({
      projectIds: input.projects.map((p) => p.id),
      baseBranches: Object.fromEntries(
        input.projects.map((p) => [p.id, p.base_branch]),
      ),
      dataDir: input.dataDir,
      source: candidate,
      ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
  const before = await validate(source ?? null);
  const after = await validate(text);
  const errors = after.errors.filter((error) => !before.errors.includes(error));
  if (errors.length) return invalid(...errors);
  if (!(await replaceConfigFile(file, source, text)))
    return invalid("merge-gate.yaml 在生成期间被改动，未写入，请重试");
  return { status: "written", file, executor };
}

/** Atomic replace; false (nothing written) when the file changed since `source`. */
async function replaceConfigFile(
  file: string,
  source: string | undefined,
  text: string,
): Promise<boolean> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const mode =
    source === undefined ? 0o600 : (await stat(file)).mode & 0o755 & ~0o022;
  const temporary = join(
    dirname(file),
    `.merge-gate.yaml.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, text, { mode, flag: "wx" });
    await chmod(temporary, mode);
    // Someone else wrote the file meanwhile: never overwrite their change.
    if ((await readTrustedConfigFile(file)) !== source) {
      await rm(temporary, { force: true });
      return false;
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return true;
}

export type MergeGateRemovalResult =
  | {
      readonly status: "removed";
      readonly file: string;
      /** The project's own executor, removed with it; absent when shared or none. */
      readonly executor?: string;
      /**
       * Push credentials only this section named, relative to the data
       * directory, for the caller to delete. The App private key is never
       * listed: other executors share it.
       */
      readonly credentials: readonly string[];
    }
  | { readonly status: "absent" }
  | { readonly status: "invalid"; readonly errors: readonly string[] };

/**
 * C-1046: take a deleted project's section out of merge-gate.yaml, with its
 * executor when no other project uses it. Same safeguards as adding one:
 * the candidate may bring no new error, and a file changed meanwhile is not
 * overwritten. A running server drops the project once it is no longer
 * registered (live-config.ts).
 */
export async function removeMergeGateProject(input: {
  readonly project: string;
  readonly dataDir: string;
  /** Registered projects, as the server validates the file against them. */
  readonly projects: readonly LiveProject[];
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<MergeGateRemovalResult> {
  const invalid = (...errors: string[]): MergeGateRemovalResult => ({
    status: "invalid",
    errors,
  });
  const file = mergeGateConfigPath(input);
  let source: string | undefined;
  try {
    source = await readTrustedConfigFile(file);
  } catch {
    return invalid("无法安全读取 merge-gate.yaml，未改动");
  }
  if (source === undefined) return { status: "absent" };
  const document = parseDocument(source, { uniqueKeys: true, strict: true });
  if (document.errors.length || document.warnings.length)
    return invalid("merge-gate.yaml 语法无效，未改动");
  const raw: unknown = document.toJS({ maxAliasCount: 0 });
  if (!object(raw) || !object(raw.projects) || !(input.project in raw.projects))
    return { status: "absent" };
  const projects = raw.projects;
  const executors = object(raw.executors) ? raw.executors : {};
  const section = projects[input.project];
  const others = Object.entries(projects).filter(
    ([id]) => id !== input.project,
  );
  const name = object(section) ? section.executor : undefined;
  const executor =
    typeof name === "string" &&
    name in executors &&
    !others.some(([, value]) => object(value) && value.executor === name)
      ? name
      : undefined;
  const push = object(section) && object(section.push) ? section.push : {};
  // Every string anywhere else in the file, normalized like a path, so
  // `./keys/x` and `keys/x` count as the same file.
  const elsewhere = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") elsewhere.add(normalize(value));
    else if (Array.isArray(value)) value.forEach(collect);
    else if (object(value)) Object.values(value).forEach(collect);
  };
  for (const [, value] of others) collect(value);
  for (const [key, value] of Object.entries(executors))
    if (key !== executor) collect(value);
  const credentials = [push.key_file, push.known_hosts_file]
    .filter(
      (path): path is string =>
        typeof path === "string" &&
        path.length > 0 &&
        !isAbsolute(path) &&
        !path.split(/[\\/]/u).includes("..") &&
        !elsewhere.has(normalize(path)),
    )
    .map((path) => normalize(path))
    .flatMap((path) =>
      path === normalize(String(push.key_file))
        ? [path, `${path}.pub`]
        : [path],
    );
  document.deleteIn(["projects", input.project]);
  if (executor !== undefined) document.deleteIn(["executors", executor]);
  const text = document.toString();
  const validate = (candidate: string | null) =>
    loadMergeGateConfig({
      projectIds: input.projects.map((p) => p.id),
      baseBranches: Object.fromEntries(
        input.projects.map((p) => [p.id, p.base_branch]),
      ),
      dataDir: input.dataDir,
      source: candidate,
      ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
  const before = await validate(source);
  const after = await validate(text);
  const errors = after.errors.filter((error) => !before.errors.includes(error));
  if (errors.length) return invalid(...errors);
  if (!(await replaceConfigFile(file, source, text)))
    return invalid("merge-gate.yaml 在改动期间被别人改过，未改动，请重试");
  return {
    status: "removed",
    file,
    ...(executor === undefined ? {} : { executor }),
    credentials,
  };
}
