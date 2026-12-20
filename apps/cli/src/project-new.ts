import { isAbsolute, join, resolve } from "node:path";
import {
  type Assignment,
  createHostOpsAssignment,
  createHumanCard,
  type EmployeeCommandPorts,
  employeeInProject,
  type ProjectId,
  postComment,
  suggestProjectCode,
  updateEmployee,
} from "@cardigan/domain";
import {
  acquireProjectNewLock,
  addMergeGateProject,
  BUILTIN_PROJECT_TEMPLATE_ID,
  bootstrapGithubRepo,
  CHECK_WORKFLOW_PATH,
  checkSeatEmployee,
  cloneBootstrappedRepo,
  describeEmployee,
  GENERIC_CHECK_COMMANDS,
  GithubBootstrapError,
  type GithubBootstrapInput,
  type GithubBootstrapResult,
  githubAppIdentities,
  listProjectNewStates,
  type NamedGithubApp,
  PROJECT_NEW_STEPS,
  type ProjectNewState,
  type ProjectNewStep,
  parseEmployeeList,
  planProjectNewStaff,
  projectIdFromName,
  projectTemplateVersion,
  readBootstrapState,
  readCheckCommands,
  readProjectNewStaffFacts,
  readProjectNewState,
  recheckBootstrapApp,
  recordGithubAppCoverage,
  recordProjectNewStep,
  STANDING_SEATS,
  writeProjectNewState,
} from "@cardigan/host";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import {
  listRoleVersions,
  persistEmployeeEffect,
  projectCodeSource,
  projectTemplateUses,
  Store,
} from "@cardigan/store";
import { type StartById, startAssignmentById } from "./assignment.js";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import {
  announceDataDir,
  githubProxyOption,
  globalActorIn,
  humanActor,
  loadProjectMergeGate,
  resolveGlobalActor,
  runCommand,
  systemClock,
  warmCommandState,
} from "./host.js";
import type { CliIo } from "./io.js";
import { copyProjectSetup } from "./project-copy.js";
import { formatDoctor, projectDoctor } from "./project-doctor.js";
import { type ProjectGithubDeps, waitForApp } from "./project-github.js";
import { applyTemplateToProject } from "./project-template.js";
import { createStandingPm, hasUnfinishedRun } from "./workflow.js";

/**
 * C-1042: `cardigan project new <项目名>` — one command from a name to a
 * running project. Every step is recorded in the progress file
 * (packages/host/src/project-new.ts); a failed or waiting step stops the
 * command with its reason, and running the same command again continues at
 * that step without creating anything twice.
 */

const USAGE = [
  "用法：cardigan project new <项目名> [--repo <仓库地址>] [--code <代号>] [--id <项目编号>]",
  "         [--template <项目模板> | --from <现有项目>] [--app-from <合并闸门执行器>]",
  "         [--path <克隆目录>] [--base-branch main] [--no-wait] [--data-dir <目录>]",
  "         [--employees E-1,E-2] [--pm-office <E-n>] [--pm-ops <E-n>] [--host-ops <E-n>]",
  "",
  "不带 --repo 时在主机 gh 登录的账号下建同名私有仓库；带 --repo 时接入已有仓库。",
  "依次建项目和代号、套用项目模板（默认 general）、建或接仓库、等 GitHub App 覆盖仓库、",
  "克隆到主机并登记、写合并闸门、给员工加上本项目、建并启动 PM Office、PM Ops 和主机运维、",
  "跑 project doctor，最后建开工需求卡并点名 PM Office。",
  "某一步失败或在等 App 安装时停下并说明原因；处理后重跑同一条命令，从这一步接着做。",
].join("\n");

const VALUE_FLAGS = [
  "repo",
  "code",
  "id",
  "template",
  "from",
  "app-from",
  "path",
  "base-branch",
  "data-dir",
  "employees",
  "pm-office",
  "pm-ops",
  "host-ops",
] as const;
type Flag = (typeof VALUE_FLAGS)[number];
const IDENTIFIER = /^[a-z0-9][a-z0-9._-]*$/u;
const MARK = { done: "✓", failed: "✗", waiting: "…" } as const;

export interface ProjectNewDeps extends ProjectGithubDeps {
  readonly bootstrap?: (
    input: GithubBootstrapInput,
  ) => Promise<GithubBootstrapResult>;
  readonly clone?: typeof cloneBootstrappedRepo;
  readonly start?: StartById;
}

interface Context {
  readonly store: Store;
  readonly io: CliIo;
  readonly dataDir: string;
  readonly state: ProjectNewState;
  readonly project: ProjectId;
  readonly wait: boolean;
  readonly deps: ProjectNewDeps;
  /** Steps whose last failure was cleared to run them again (C-1049). */
  readonly retried: Set<ProjectNewStep>;
}
type StepOutcome = { readonly message: string; readonly waiting?: true };

export async function runProjectNew(
  args: readonly string[],
  io: CliIo,
  deps: ProjectNewDeps = {},
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  resolveGlobalActor(io);
  const flags: Partial<Record<Flag, string>> = {};
  const positionals: string[] = [];
  let wait = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--no-wait") {
      wait = false;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2) as Flag;
    const value = args[i + 1];
    if (
      !(VALUE_FLAGS as readonly string[]).includes(name) ||
      flags[name] !== undefined ||
      value === undefined ||
      value.startsWith("--")
    )
      throw new CliError(`不认识的参数：${arg}`, EXIT.usage, [USAGE]);
    flags[name] = value;
    i++;
  }
  const name = positionals[0]?.trim();
  if (positionals.length !== 1 || !name)
    throw new CliError("需要一个项目名", EXIT.usage, [USAGE]);
  if (flags.template !== undefined && flags.from !== undefined)
    throw new CliError("--template 和 --from 只能选一个", EXIT.usage, [USAGE]);
  if (flags.id !== undefined && !IDENTIFIER.test(flags.id))
    throw new CliError(
      `项目编号不合法：${JSON.stringify(flags.id)}；只允许小写字母、数字和 . _ -`,
      EXIT.usage,
    );

  const dataDir = announceDataDir(io, flags["data-dir"]);
  const store = Store.open({ dataDir });
  let release: (() => Promise<void>) | undefined;
  try {
    const opened = await openState(store, io, dataDir, name, flags);
    release = opened.release;
    const { state } = opened;
    const context: Context = {
      store,
      io,
      dataDir,
      state,
      project: state.project as ProjectId,
      wait,
      deps,
      retried: new Set(),
    };
    io.stdout(
      `新建项目 ${state.input.name}：编号 ${state.project}，代号 ${state.input.code}`,
    );
    for (const step of PROJECT_NEW_STEPS) {
      const recorded = state.steps[step.key];
      if (recorded?.status === "done") {
        io.stdout(`${MARK.done} ${step.label}：${recorded.message}（已完成）`);
        continue;
      }
      if (recorded?.status === "failed") {
        // C-1049: the step runs again; its last failure no longer applies.
        delete state.steps[step.key];
        context.retried.add(step.key);
        state.updated_at = now(deps);
        await writeProjectNewState(dataDir, state);
      }
      let outcome: StepOutcome;
      try {
        outcome = await STEPS[step.key](context);
      } catch (error) {
        const reason = failureReason(error);
        recordProjectNewStep(state, step.key, "failed", reason, now(deps));
        await writeProjectNewState(dataDir, state);
        io.stderr(`${MARK.failed} ${step.label}：${reason}`);
        io.stderr(
          `修好后重跑 cardigan project new ${quote(state.input.name)}，从这一步接着做；已完成的步骤不会重做。`,
        );
        return EXIT.failure;
      }
      recordProjectNewStep(
        state,
        step.key,
        outcome.waiting ? "waiting" : "done",
        outcome.message,
        now(deps),
      );
      await writeProjectNewState(dataDir, state);
      if (outcome.waiting) {
        io.stdout(`${MARK.waiting} ${step.label}：${outcome.message}`);
        io.stdout(
          `装好后重跑 cardigan project new ${quote(state.input.name)}，从这一步接着做。`,
        );
        return EXIT.failure;
      }
      io.stdout(`${MARK.done} ${step.label}：${outcome.message}`);
    }
    state.finished_at ??= now(deps);
    await writeProjectNewState(dataDir, state);
    io.stdout(
      `项目 ${state.project} 已建好；开工需求卡 ${state.outputs.kickoff_card} 已点名 PM Office。`,
    );
    return EXIT.ok;
  } finally {
    await release?.();
    store.close();
  }
}

const now = (deps: ProjectNewDeps) =>
  (deps.now?.() ?? new Date()).toISOString();
const quote = (text: string) =>
  /^[A-Za-z0-9._-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

function failureReason(error: unknown): string {
  if (error instanceof GithubBootstrapError)
    return `${error.step}：${error.message}`;
  if (error instanceof CliError)
    return [error.message, ...error.details].join("；");
  return error instanceof Error ? error.message : String(error);
}

/**
 * C-1049: hold the project's lock for the rest of the run, or stop: another
 * `project new` (a terminal, or the page) is already running it.
 */
async function lockProject(
  dataDir: string,
  project: string,
): Promise<() => Promise<void>> {
  const lock = await acquireProjectNewLock(dataDir, project);
  if (lock.ok) return lock.release;
  throw new CliError(
    `项目 ${project} 正在由另一个 cardigan project new（进程 ${lock.holder.pid}，${lock.holder.since} 开始）新建，这次没有执行任何步骤；等它结束后再重跑。确认那个进程已经不在时，删掉 ${lock.file} 再重跑`,
    EXIT.failure,
  );
}

/**
 * The progress record to continue, or a new one, with the project's lock
 * held. A rerun finds it by the project number, or by the name when no
 * number is given; flags given again must match what the first run used.
 */
async function openState(
  store: Store,
  io: CliIo,
  dataDir: string,
  name: string,
  flags: Partial<Record<Flag, string>>,
): Promise<{
  readonly state: ProjectNewState;
  readonly release: () => Promise<void>;
}> {
  const found =
    flags.id !== undefined
      ? await readProjectNewState(dataDir, flags.id)
      : (await listProjectNewStates(dataDir))
          .filter((s) => s.input.name === name)
          .at(-1);
  if (found) {
    const release = await lockProject(dataDir, found.project);
    try {
      // Read again under the lock: an earlier run may have gone on meanwhile.
      const existing =
        (await readProjectNewState(dataDir, found.project)) ?? found;
      checkResume(store, io, existing, name, flags);
      return { state: existing, release };
    } catch (error) {
      await release();
      throw error;
    }
  }
  return createState(store, io, dataDir, name, flags);
}

/** A rerun's flags against the record it continues. */
function checkResume(
  store: Store,
  io: CliIo,
  existing: ProjectNewState,
  name: string,
  flags: Partial<Record<Flag, string>>,
): void {
  const recorded: Partial<Record<Flag, string | undefined>> = {
    repo: existing.input.repo_url,
    code: existing.input.code,
    template: existing.input.template,
    from: existing.input.from,
    "app-from": existing.input.app_from,
    path: existing.input.path,
    "base-branch": existing.input.base_branch,
  };
  for (const [flag, value] of Object.entries(recorded)) {
    const given = flags[flag as Flag];
    const comparable =
      flag === "path" && given !== undefined ? resolve(io.cwd, given) : given;
    if (comparable !== undefined && comparable !== value)
      throw new CliError(
        `项目 ${existing.project} 上次用的 --${flag} 是 ${value ?? "（未给）"}，续做时不能改；保持一致，或换一个项目名重新开始`,
        EXIT.usage,
      );
  }
  if (existing.input.name !== name)
    throw new CliError(
      `项目 ${existing.project} 上次的项目名是 ${existing.input.name}，续做时不能改`,
      EXIT.usage,
    );
  resumeStaffFlags(store, existing, flags);
}

async function createState(
  store: Store,
  io: CliIo,
  dataDir: string,
  name: string,
  flags: Partial<Record<Flag, string>>,
): Promise<{
  readonly state: ProjectNewState;
  readonly release: () => Promise<void>;
}> {
  const taken = store.listProjects();
  const codes = taken.flatMap((p) => (p.code ? [p.code] : []));
  let project = flags.id ?? projectIdFromName(name);
  let code = flags.code;
  if (!project) {
    // A name without ASCII letters or digits: number it after its code.
    code ??= suggestProjectCode("PRJ", codes);
    project = code.toLowerCase();
  }
  if (taken.some((p) => p.id === project))
    throw new CliError(
      `项目编号 ${project} 已被现有项目占用，没有改动它；用 --id <项目编号> 换一个`,
      EXIT.usage,
    );
  code ??= suggestProjectCode(projectCodeSource({ id: project, name }), codes);
  if (codes.includes(code))
    throw new CliError(
      `代号 ${code} 已被现有项目占用；用 --code <代号> 换一个`,
      EXIT.usage,
    );
  if (flags.from !== undefined && !store.getProject(flags.from))
    throw new CliError(`来源项目 ${flags.from} 不存在`, EXIT.usage);
  const path =
    flags.path === undefined
      ? join(dataDir, "repos", project)
      : resolve(io.cwd, flags.path);
  if (!isAbsolute(path))
    throw new CliError("--path 必须能解析成绝对路径", EXIT.usage);
  const at = new Date().toISOString();
  const state: ProjectNewState = {
    version: 1,
    project,
    input: {
      name,
      code,
      ...(flags.repo === undefined ? {} : { repo_url: flags.repo }),
      ...(flags.from === undefined
        ? { template: flags.template ?? BUILTIN_PROJECT_TEMPLATE_ID }
        : { from: flags.from }),
      ...(flags["app-from"] === undefined
        ? {}
        : { app_from: flags["app-from"] }),
      path,
      base_branch: flags["base-branch"] ?? "main",
      ...staffInput(store, flags),
    },
    outputs: {},
    steps: {},
    created_at: at,
    updated_at: at,
  };
  const release = await lockProject(dataDir, project);
  try {
    // Another run of this number, started and ended since the lookup above.
    const raced = await readProjectNewState(dataDir, project);
    if (raced)
      throw new CliError(
        `项目编号 ${project} 已有新建记录（项目名 ${raced.input.name}）；重跑 cardigan project new ${quote(raced.input.name)} 续做，或用 --id <项目编号> 换一个`,
        EXIT.usage,
      );
    await writeProjectNewState(dataDir, state);
    return { state, release };
  } catch (error) {
    await release();
    throw error;
  }
}

type StaffInput = Pick<
  ProjectNewState["input"],
  "employees" | "pm_office" | "pm_ops" | "host_ops"
>;

/**
 * The staffing flags given now, checked against the employee table up front
 * (missing, inactive, wrong role or external), so a typo stops the command
 * before a repository is created.
 */
function staffInput(
  store: Store,
  flags: Partial<Record<Flag, string>>,
): StaffInput {
  const input: {
    employees?: readonly string[];
    pm_office?: string;
    pm_ops?: string;
    host_ops?: string;
  } = {};
  if (flags.employees !== undefined) {
    const list = parseEmployeeList(flags.employees);
    if (!list.length)
      throw new CliError("--employees 需要至少一个员工编号", EXIT.usage);
    input.employees = list;
  }
  // External seats are checked again when the staffing is planned.
  const facts = {
    employees: store.uow.read((tx) => tx.employees.list()),
    external: new Set<string>(),
  };
  const problems: string[] = [];
  for (const spec of STANDING_SEATS) {
    const reference = flags[spec.flag]?.trim();
    if (reference === undefined) continue;
    const checked = checkSeatEmployee(facts, spec.key, reference);
    if (checked.ok) input[spec.key] = checked.employee.id;
    else problems.push(checked.problem);
  }
  if (problems.length) throw new CliError(problems.join("；"), EXIT.usage);
  return input;
}

/**
 * Rerun: staffing flags may still be added while no staffing is recorded
 * (e.g. the first run stopped because no PM could be chosen); once recorded
 * they must match it, like every other flag.
 */
function resumeStaffFlags(
  store: Store,
  state: ProjectNewState,
  flags: Partial<Record<Flag, string>>,
): void {
  const given = staffInput(store, flags);
  const keys = ["employees", "pm_office", "pm_ops", "host_ops"] as const;
  const flagOf = {
    employees: "employees",
    pm_office: "pm-office",
    pm_ops: "pm-ops",
    host_ops: "host-ops",
  } as const;
  const text = (value: string | readonly string[] | undefined) =>
    Array.isArray(value) ? value.join(",") : (value as string | undefined);
  for (const key of keys) {
    const after = text(given[key]);
    if (after === undefined) continue;
    const before = text(state.input[key]);
    if (after === before) continue;
    if (state.outputs.staff !== undefined)
      throw new CliError(
        `项目 ${state.project} 的员工和常驻 PM 已经定了，上次的 --${flagOf[key]} 是 ${before ?? "（未给）"}，续做时不能改`,
        EXIT.usage,
      );
    (state.input as { [k in typeof key]?: unknown })[key] = given[key];
  }
}

const STEPS: Record<ProjectNewStep, (c: Context) => Promise<StepOutcome>> = {
  project: async ({ store, state, project }) => {
    const existing = store.getProject(project);
    if (existing) {
      // Created by the interrupted first run, just before it could say so.
      if (existing.code !== state.input.code)
        throw new CliError(
          `项目 ${project} 已存在且代号是 ${existing.code ?? "（无）"}，不是这次要建的，没有改动它`,
          EXIT.usage,
        );
      return { message: `项目 ${project}，代号 ${existing.code}` };
    }
    const created = store.createProject({
      id: project,
      code: state.input.code,
      name: state.input.name,
    });
    if (!created.ok)
      throw new CliError(
        formatCommandError("创建项目", project, created.error),
        EXIT.usage,
      );
    return { message: `项目 ${project}，代号 ${created.value.code}` };
  },

  setup: async ({ store, io, dataDir, state, project }) => {
    if (state.input.from !== undefined) {
      const copied = await copyProjectSetup(store, io, {
        from: state.input.from,
        to: project,
        dataDir,
      });
      return {
        message: `从项目 ${state.input.from} 复制了 ${copied.copied_roles.length + copied.kept_roles.length} 个角色和项目偏好；授权和门禁类不复制，由人设置`,
      };
    }
    const applied = await applyTemplateToProject(store, io, {
      project,
      template: state.input.template ?? BUILTIN_PROJECT_TEMPLATE_ID,
      actor: humanActor(project, store),
      dataDir,
    });
    return {
      message: `按项目模板 ${applied.template_id} 第 ${applied.version} 版：${applied.copied_roles.length + applied.kept_roles.length} 个角色、${applied.preferences.length} 项偏好`,
    };
  },

  github: async ({ store, io, dataDir, state, project, deps }) => {
    const app = await chooseApp(io, state.input.app_from);
    state.outputs.app_executor = app.executor;
    const result = await (deps.bootstrap ?? bootstrapGithubRepo)({
      project,
      dataDir,
      ...(state.input.repo_url === undefined
        ? {}
        : { repoUrl: state.input.repo_url }),
      baseBranch: state.input.base_branch,
      checks: await checkCommands(store, state, project),
      description: state.input.name,
      app: { appId: app.appId, privateKeyFile: app.privateKeyFile },
      ...(await githubProxyOption(store, io, dataDir)),
      progress: (_step, message) => io.stdout(`    ${message}`),
    });
    Object.assign(state.outputs, {
      repo: `${result.repo.owner}/${result.repo.name}`,
      remote: result.remote,
      html_url: result.htmlUrl,
      key_file: result.keyFile,
      known_hosts_file: result.knownHostsFile,
      ...(result.checks ? { checks: result.checks } : {}),
    });
    return {
      message: `${result.created ? "私有仓库" : "已接入仓库"} ${result.htmlUrl}（基线 ${result.baseBranch}），检查工作流${result.workflow === "committed" ? "已提交" : "已存在"}${result.checks === "blank" ? "，六步命令都是 true" : ""}`,
    };
  },

  app: async ({ store, io, dataDir, state, project, wait, deps, retried }) => {
    const repo = state.outputs.repo as string;
    const clock = { now: () => now(deps) };
    let recorded = (await readBootstrapState(dataDir, project))?.app;
    if (!recorded)
      throw new CliError("GitHub 引导没有记下 App 检查结果", EXIT.failure);
    if (
      recorded.status === "missing" &&
      (state.steps.app !== undefined || retried.has("app"))
    ) {
      // A rerun: maybe installed meanwhile and the patrol has not seen it yet.
      const rechecked = await (deps.recheck ?? recheckBootstrapApp)({
        dataDir,
        project,
        ...(await githubProxyOption(store, io, dataDir)),
      });
      if (rechecked) recorded = rechecked.state.app ?? recorded;
    }
    const slug = recorded.slug ?? "app";
    if (recorded.status === "missing") {
      const link =
        recorded.install_url ??
        `https://github.com/apps/${slug}/installations/new`;
      recordGithubAppCoverage(
        store,
        project,
        { repo, app: slug, install_url: link, covered: false },
        clock,
      );
      io.stdout(
        `${MARK.waiting} GitHub App ${slug} 还没覆盖 ${repo}，已在 Needs You 放安装链接：${link}`,
      );
      if (
        !wait ||
        (await waitForApp(store, io, dataDir, project, repo, clock, deps)) !==
          EXIT.ok
      )
        return {
          waiting: true,
          message: `等所有者把 GitHub App ${slug} 装到 ${repo}：${link}`,
        };
      recorded = (await readBootstrapState(dataDir, project))?.app ?? recorded;
    } else
      recordGithubAppCoverage(
        store,
        project,
        {
          repo,
          app: slug,
          install_url: `https://github.com/apps/${slug}/installations/new`,
          covered: true,
        },
        clock,
      );
    if (recorded.status !== "covered" || recorded.installation_id === undefined)
      throw new CliError("GitHub App 覆盖状态不明，重跑一次", EXIT.failure);
    state.outputs.installation_id = recorded.installation_id;
    return {
      message: `GitHub App ${slug} 已覆盖仓库（安装 ${recorded.installation_id}）`,
    };
  },

  clone: async ({ dataDir, state, project, deps }) => {
    const outcome = await (deps.clone ?? cloneBootstrappedRepo)({
      dataDir,
      project,
      remote: state.outputs.remote as string,
      path: state.input.path,
      baseBranch: state.input.base_branch,
    });
    return {
      message: `${state.input.path}${outcome === "present" ? "（已有，沿用）" : ""}`,
    };
  },

  repo: async ({ store, state, project }) => {
    const result = store.setProjectRepo({
      project_id: project,
      repo_path: state.input.path,
      base_branch: state.input.base_branch,
    });
    if (!result.ok)
      throw new CliError(
        formatCommandError("设置项目仓库", project, result.error),
        EXIT.usage,
      );
    return {
      message: `${result.value.repo_path}，基线 ${result.value.base_branch}`,
    };
  },

  merge_gate: async ({ store, io, dataDir, state, project }) => {
    const before = await loadProjectMergeGate(store, project, io, dataDir);
    if (before.status === "enabled")
      return {
        message: `已有本项目段，执行器 ${before.executor?.name ?? "local"}`,
      };
    const app = await chooseApp(io, state.outputs.app_executor);
    const written = await addMergeGateProject({
      project,
      repo: state.outputs.repo as string,
      dataDir,
      projects: store
        .listProjects()
        .map((p) => ({ id: p.id, base_branch: p.base_branch ?? "main" })),
      env: io.env,
      app: {
        appId: app.appId,
        installationId: state.outputs.installation_id as number,
        privateKeyFile: app.privateKeyFile,
        botLogin: app.botLogin,
      },
      push: {
        keyFile: state.outputs.key_file as string,
        knownHostsFile: state.outputs.known_hosts_file as string,
      },
    });
    if (written.status === "invalid")
      throw new CliError(
        `merge-gate.yaml 未改动：${written.errors.join("；")}`,
        EXIT.failure,
      );
    const after = await loadProjectMergeGate(store, project, io, dataDir);
    if (after.status !== "enabled")
      throw new CliError(
        `merge-gate.yaml 已写入，但本项目段没有生效：${after.status === "invalid" ? after.reason : "没有读到"}`,
        EXIT.failure,
      );
    state.outputs.merge_gate_executor = written.executor;
    return {
      message: `已写入项目段和执行器 ${written.executor}，运行中的 server 自动读取`,
    };
  },

  employees: async (context) => {
    const { store, state, project } = context;
    const { staff, left_out } = await ensureStaff(context);
    const added = addProjectToEmployees(store, project, staff.add);
    const unstaffed = store.uow.read((tx) => {
      const roles = new Set(
        listRoleVersions(tx, project)
          .filter((role) => role.status !== "inactive")
          .map((role) => role.role_id as string),
      );
      const staffed = new Set(
        tx.employees
          .list()
          .filter((e) => e.status === "active" && employeeInProject(e, project))
          .map((e) => e.role_id as string),
      );
      return [...roles].filter((role) => !staffed.has(role));
    });
    state.outputs.employees = [
      ...new Set([...(state.outputs.employees ?? []), ...added]),
    ];
    return {
      message: [
        added.length
          ? `加上本项目：${added.join("、")}`
          : staff.add.length
            ? "选中的员工都已服务本项目"
            : "没有要加的员工",
        ...(left_out.length
          ? [`专属员工、没加的：${left_out.join("、")}`]
          : []),
        `常驻：${seatSummary(store, staff)}`,
        ...(unstaffed.length
          ? [`没有员工的角色：${unstaffed.join("、")}`]
          : []),
      ].join("；"),
    };
  },

  standing: async (context) => {
    const { store, state, project } = context;
    const { staff, fresh } = await ensureStaff(context);
    // A progress file from before C-1045 recorded no staffing in step 8.
    if (fresh) addProjectToEmployees(store, project, staff.add);
    warmCommandState(store, project);
    const office = createStandingPm(store, project, "office", {
      ...(staff.pm_office === undefined ? {} : { employee: staff.pm_office }),
      issueToken: false,
    });
    const ops = createStandingPm(store, project, "ops", {
      ...(staff.pm_ops === undefined ? {} : { employee: staff.pm_ops }),
      issueToken: false,
    });
    const hostOps = store.uow.run((tx) => {
      const result = createHostOpsAssignment(
        loadCommandState(tx, project),
        humanActor(project, store),
        staff.host_ops === undefined ? {} : { employee_id: staff.host_ops },
        { clock: systemClock, ids: tx.ids },
      );
      if (!result.ok)
        throw new CliError(
          formatCommandError("创建主机运维", project, result.error),
          EXIT.usage,
        );
      persistEffect(tx, project, result.value);
      return result.value.data;
    });
    Object.assign(state.outputs, {
      pm_office: office.assignment.id,
      pm_ops: ops.assignment.id,
      host_ops: hostOps.assignment.id,
    });
    const holder = (a: Assignment) =>
      a.employee_id === undefined ? "" : `（${a.employee_id}）`;
    return {
      message: `PM Office ${office.assignment.id}${holder(office.assignment)}、PM Ops ${ops.assignment.id}${holder(ops.assignment)}、主机运维 ${hostOps.assignment.id}${holder(hostOps.assignment)}`,
    };
  },
  start: async ({ store, io, dataDir, state, project, deps }) => {
    const standing = [
      ["PM Office", state.outputs.pm_office],
      ["PM Ops", state.outputs.pm_ops],
      ["主机运维", state.outputs.host_ops],
    ] as const;
    const started: string[] = [];
    for (const [label, id] of standing) {
      const assignment_id = id as Assignment["id"];
      if (hasUnfinishedRun(store, project, assignment_id)) continue;
      const code = await (deps.start ?? startAssignmentById)({
        store,
        io,
        project_id: project,
        assignment_id,
        dataDir,
      });
      if (code !== EXIT.ok)
        throw new CliError(
          `启动 ${label}（${assignment_id}）失败，退出码 ${code}`,
          EXIT.failure,
        );
      started.push(label);
    }
    return {
      message: started.length ? `已启动 ${started.join("、")}` : "都已在运行",
    };
  },

  doctor: async ({ store, io, dataDir, project }) => {
    const items = await projectDoctor({
      store,
      project,
      io,
      dataDir,
      now: new Date().toISOString(),
    });
    io.stdout(
      formatDoctor(project, store.getProject(project)?.code ?? null, items)
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n"),
    );
    // Remote machines (12–18) are added later with the machine wizard.
    const missing = items.filter(
      (item) => item.status === "missing" && !/^1[2-8]\b/u.test(item.step),
    );
    if (missing.length)
      throw new CliError(
        `还缺：${missing.map((item) => `${item.step} ${item.title}（${item.detail}）`).join("；")}`,
        EXIT.failure,
      );
    const notes = items.filter((item) => item.status === "warn");
    return {
      message: `没有缺项${notes.length ? `；提醒：${notes.map((item) => `${item.step} ${item.title}`).join("、")}` : ""}`,
    };
  },

  kickoff: async ({ store, dataDir, state, project }) => {
    const actor = humanActor(project, store);
    const { name, code, base_branch } = state.input;
    if (state.outputs.kickoff_card === undefined) {
      const goal = [
        `新项目 ${name}（${code}）已建好：仓库 ${state.outputs.html_url}，基线 ${base_branch}，只用本机。`,
        "和所有者确认第一批要做的事，拆成卡片开工。",
      ].join("\n");
      const card = runCommand(store, {
        operation: "创建开工需求卡",
        target: name,
        project_id: project,
        actor,
        reduce: (s, a, ports) =>
          createHumanCard(
            s,
            a,
            {
              template_id: "story",
              title: `开工：${name}`,
              goal,
              acceptance_criteria: [],
              source: { kind: "quote", text: goal },
            },
            ports,
          ),
      });
      state.outputs.kickoff_card = card.id;
      // Saved before the comment, so a rerun never opens a second card.
      await writeProjectNewState(dataDir, state);
    }
    const card_id = state.outputs.kickoff_card as string;
    if (state.outputs.kickoff_entry === undefined) {
      const office = state.outputs.pm_office as string;
      const body = [
        `@${office} PM Office：新项目 ${name} 已建好，请在本卡和所有者确认第一批需求并拆解开工。`,
        ...(state.outputs.checks === "blank"
          ? [
              `检查命令现在是空命令（六步都是 true），代码搭起来后请按实际技术栈改 ${CHECK_WORKFLOW_PATH} 和合并闸门的步骤命令。`,
            ]
          : []),
      ].join("\n");
      const entry = runCommand(store, {
        operation: "点名 PM Office",
        target: card_id,
        project_id: project,
        actor,
        reduce: (s, a, ports) =>
          postComment(
            s,
            a,
            {
              card_id: card_id as never,
              body,
              mentions: [office],
            },
            ports,
          ),
      });
      if (!entry) throw new CliError("评论保存失败", EXIT.failure);
      state.outputs.kickoff_entry = entry.id;
      // Saved at once too: a rerun never posts the instruction twice.
      await writeProjectNewState(dataDir, state);
    }
    return {
      message: `${card_id}，已点名 PM Office ${state.outputs.pm_office}`,
    };
  },
};

type RecordedStaff = NonNullable<ProjectNewState["outputs"]["staff"]>;

/**
 * The staffing of the first run, or the default plan (C-1045) recorded now:
 * saved before anything is changed, so every rerun keeps the same people.
 */
async function ensureStaff({
  store,
  dataDir,
  state,
  project,
}: Context): Promise<{
  staff: RecordedStaff;
  left_out: readonly string[];
  fresh: boolean;
}> {
  if (state.outputs.staff)
    return { staff: state.outputs.staff, left_out: [], fresh: false };
  const facts = readProjectNewStaffFacts(store, project);
  const { employees, pm_office, pm_ops, host_ops } = state.input;
  const planned = planProjectNewStaff(facts, {
    ...(employees === undefined ? {} : { employees }),
    ...(pm_office === undefined ? {} : { pm_office }),
    ...(pm_ops === undefined ? {} : { pm_ops }),
    ...(host_ops === undefined ? {} : { host_ops }),
  });
  if (!planned.ok) throw new CliError(planned.problems.join("；"), EXIT.usage);
  const { plan } = planned;
  const reasons: Record<string, string> = {};
  for (const spec of STANDING_SEATS) {
    const reason = plan.reasons[spec.key];
    if (reason !== undefined) reasons[spec.key] = reason;
  }
  const staff: RecordedStaff = {
    add: plan.add,
    ...(plan.seats.pm_office === undefined
      ? {}
      : { pm_office: plan.seats.pm_office }),
    ...(plan.seats.pm_ops === undefined ? {} : { pm_ops: plan.seats.pm_ops }),
    ...(plan.seats.host_ops === undefined
      ? {}
      : { host_ops: plan.seats.host_ops }),
    reasons,
  };
  state.outputs.staff = staff;
  await writeProjectNewState(dataDir, state);
  const name = new Map<string, { id: string; name: string }>(
    facts.employees.map((e) => [e.id, e]),
  );
  return {
    staff,
    left_out: plan.dedicated.map((id) =>
      describeEmployee(name.get(id) ?? { id, name: "" }).trim(),
    ),
    fresh: true,
  };
}

function seatSummary(store: Store, staff: RecordedStaff): string {
  const employees = store.uow.read((tx) => tx.employees.list());
  return STANDING_SEATS.map((spec) => {
    const id = staff[spec.key];
    if (id === undefined) return `${spec.label}（未指定员工）`;
    const employee = employees.find((e) => e.id === id);
    const reason = staff.reasons[spec.key];
    return `${spec.label} ${employee ? describeEmployee(employee) : id}${reason ? `（${reason}）` : ""}`;
  }).join("、");
}

/** Add `project` to these employees' project lists; returns who changed. */
function addProjectToEmployees(
  store: Store,
  project: ProjectId,
  ids: readonly string[],
): string[] {
  if (!ids.length) return [];
  return store.uow.run((tx) => {
    const operator = globalActorIn(tx);
    const ports: EmployeeCommandPorts = {
      clock: systemClock,
      ids: tx.global_ids,
      roleTransferFacts: tx.employees.roleTransferFacts,
    };
    const names: string[] = [];
    for (const id of ids) {
      const employee = tx.employees.list().find((e) => e.id === id);
      if (!employee || employeeInProject(employee, project)) continue;
      const result = updateEmployee(
        tx.employees.list(),
        operator,
        employee.id,
        { projects: [...(employee.projects ?? []), project] },
        ports,
      );
      if (!result.ok)
        throw new CliError(
          formatCommandError("更新员工", employee.id, result.error),
          EXIT.usage,
        );
      persistEmployeeEffect(tx, result.value);
      names.push(describeEmployee(employee));
    }
    return names;
  });
}

/** The App identity the new executor shares: the named one, or the only one. */
async function chooseApp(
  io: CliIo,
  executor: string | undefined,
): Promise<NamedGithubApp> {
  const apps = await githubAppIdentities({ env: io.env });
  if (executor !== undefined) {
    const named = apps.find((app) => app.executor === executor);
    if (!named)
      throw new CliError(
        `merge-gate.yaml 里没有名为 ${executor} 的 GitHub 执行器`,
        EXIT.usage,
      );
    return named;
  }
  const distinct = new Map(
    apps.map((app) => [
      `${app.appId}\0${app.privateKeyFile}\0${app.botLogin}`,
      app,
    ]),
  );
  const [only, ...more] = distinct.values();
  if (!only)
    throw new CliError(
      "merge-gate.yaml 里还没有 GitHub 执行器，读不到 GitHub App 身份；先按 docs/templates/merge-gate-github-executor.yaml 给一个现有项目配好",
      EXIT.usage,
    );
  if (more.length)
    throw new CliError(
      `merge-gate.yaml 里有 ${distinct.size} 套 GitHub App 身份；用 --app-from <执行器> 指定沿用哪一个`,
      EXIT.usage,
    );
  return only;
}

/**
 * The commands an existing pnpm repository's workflow gets: the template's,
 * or the source project's workflow for `--from`. A repository without a
 * pnpm project gets blank commands regardless (the bootstrap decides).
 */
async function checkCommands(
  store: Store,
  state: ProjectNewState,
  project: ProjectId,
) {
  if (state.input.from !== undefined) {
    const source = store.getProject(state.input.from);
    const read = source?.repo_path
      ? await readCheckCommands({
          repository: source.repo_path,
          branch: source.base_branch ?? "main",
          workflow: CHECK_WORKFLOW_PATH,
        })
      : undefined;
    return { ...GENERIC_CHECK_COMMANDS, ...read?.commands };
  }
  const use = store.uow.read(() =>
    projectTemplateUses(store.database).find((u) => u.project_id === project),
  );
  return projectTemplateVersion(
    store,
    use?.template_id ?? state.input.template ?? BUILTIN_PROJECT_TEMPLATE_ID,
    use?.template_version,
  ).content.check_commands;
}
