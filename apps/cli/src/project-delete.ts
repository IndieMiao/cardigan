import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type Assignment,
  deactivateEmployee,
  type Employee,
  type EmployeeCommandPorts,
  type EmployeeEffect,
  type GlobalIdAllocator,
  globalEventActor,
  type ProjectId,
  pausedByHuman,
  type Result,
  updateEmployee,
} from "@cardigan/domain";
import {
  existingProjectPaths,
  GithubBootstrapError,
  mergeGateConfigPath,
  projectDataPaths,
  readBootstrapState,
  readProjectNewState,
  readTrustedConfigFile,
  removeMergeGateProject,
  removeProjectPaths,
  revokeDeployKey,
  type ToolRunner,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import {
  deleteProjectRows,
  type ProjectRecord,
  persistEmployeeEffect,
  Store,
} from "@cardigan/store";
import { type StopById, stopAssignmentById } from "./assignment.js";
import { CliError, EXIT, formatCommandError } from "./errors.js";
import {
  announceDataDir,
  globalActorIn,
  loadProjectMergeGate,
  resolveGlobalActor,
  systemClock,
} from "./host.js";
import type { CliIo } from "./io.js";
import { terminalExecution } from "./runtime-check.js";

/**
 * C-1046: `cardigan project delete <p>` — the counterpart of `project new`.
 * It lists what goes, asks for the project number, then archives the
 * project (no loop dispatches or merges for it any more), stops its
 * sessions and revokes its Tokens, backs the database up, removes its
 * merge-gate section and deploy key, deletes its rows in one transaction
 * (employees lose it from their project lists in the same one) and finally
 * its directories. `--archive` stops after the first three steps and keeps
 * everything; `cardigan project restore <p>` brings it back. A running
 * server needs no restart: it forgets the project's cached state and the
 * database ignores late writes for it (packages/store project-retirement).
 */

const USAGE = [
  "用法：cardigan project delete <项目编号> [--archive] [--confirm <项目编号>] [--skip-github] [--data-dir <目录>]",
  "      cardigan project restore <项目编号> [--data-dir <目录>]",
  "",
  "先列出要删的内容，再要求输入项目编号确认（--confirm 直接给出）。",
  "--archive 只停用：项目从列表和派工中消失，常驻会话暂停，数据全部保留，可用 project restore 恢复。",
  "删除前自动备份数据库；GitHub 仓库本身不删，只撤掉部署密钥并给出仓库的删除入口。",
  "--skip-github 不撤部署密钥（主机 gh 不可用时），输出里给出手工撤掉的位置。",
].join("\n");

export interface ProjectDeleteDeps {
  readonly stop?: StopById;
  /** `gh` for the deploy key; tests pass a fake. */
  readonly run?: ToolRunner;
  /** The control host's runtime; resolved like `assignment stop` otherwise. */
  readonly execution?: ExecutionConfig;
  readonly now?: () => Date;
}

interface Flags {
  archive: boolean;
  skipGithub: boolean;
  confirm?: string;
  dataDir?: string;
}

function parse(args: readonly string[]): { project: string; flags: Flags } {
  const flags: Flags = { archive: false, skipGithub: false };
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--archive") flags.archive = true;
    else if (arg === "--skip-github") flags.skipGithub = true;
    else if (arg === "--confirm" || arg === "--data-dir") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--"))
        throw new CliError(`${arg} 需要一个值`, EXIT.usage, [USAGE]);
      if (arg === "--confirm") flags.confirm = value;
      else flags.dataDir = value;
    } else if (arg.startsWith("--"))
      throw new CliError(`不认识的参数：${arg}`, EXIT.usage, [USAGE]);
    else positionals.push(arg);
  }
  const project = positionals[0];
  if (positionals.length !== 1 || !project)
    throw new CliError("需要一个项目编号", EXIT.usage, [USAGE]);
  return { project, flags };
}

const inside = (root: string, path: string) => {
  const part = relative(resolve(root), resolve(path));
  return (
    part !== "" &&
    part !== ".." &&
    !part.startsWith(`..${sep}`) &&
    !isAbsolute(part)
  );
};

/** The employee changes deleting the project makes. */
function employeePlan(employees: readonly Employee[], project: ProjectId) {
  const narrowed: Employee[] = [];
  const deactivated: Employee[] = [];
  for (const employee of employees) {
    const projects = employee.projects ?? [];
    if (!projects.includes(project)) continue;
    // An empty list means every project: never leave one behind.
    if (projects.length > 1) narrowed.push(employee);
    else if (employee.status === "active") deactivated.push(employee);
  }
  return { narrowed, deactivated };
}

/**
 * The employee commands of the plan, applied in order to a running copy of
 * the list so each one validates against the earlier ones.
 */
function employeeEffects(
  employees: readonly Employee[],
  project: ProjectId,
  operator: ReturnType<typeof globalActorIn>,
  ports: EmployeeCommandPorts,
): EmployeeEffect[] {
  let list = [...employees];
  const plan = employeePlan(list, project);
  const effects: EmployeeEffect[] = [];
  const keep = (
    operation: string,
    id: string,
    result: Result<EmployeeEffect>,
  ) => {
    if (!result.ok)
      throw new CliError(
        formatCommandError(operation, id, result.error),
        EXIT.failure,
        ["什么都没有删；修好这名员工的资料后重跑。"],
      );
    list = list.map((e) =>
      e.id === result.value.data.id ? result.value.data : e,
    );
    effects.push(result.value);
  };
  for (const employee of plan.narrowed)
    keep(
      "更新员工",
      employee.id,
      updateEmployee(
        list,
        operator,
        employee.id,
        { projects: (employee.projects ?? []).filter((p) => p !== project) },
        ports,
      ),
    );
  for (const employee of plan.deactivated)
    keep(
      "停用员工",
      employee.id,
      deactivateEmployee(list, operator, employee.id, ports),
    );
  return effects;
}

/** Ids for checking the employee plan before anything changes; nothing is kept. */
const DRY_IDS: GlobalIdAllocator = {
  nextEmployeeId: () => "E-0" as never,
  nextMemberId: () => "M-0" as never,
  nextEventId: () => "dry-run" as never,
  nextEventSequence: () => 0,
};

/**
 * Paths another project still uses stay: a shared or parent `repo_path`,
 * or anything holding another project's own directories.
 */
function unshared(
  store: Store,
  dataDir: string,
  project: ProjectId,
  paths: readonly string[],
): string[] {
  const others = store.listProjects().filter((p) => p.id !== project);
  const used = others.flatMap((p) => [
    ...(p.repo_path ? [resolve(p.repo_path)] : []),
    ...projectDataPaths(p.id).map((path) => resolve(dataDir, path)),
  ]);
  return paths.filter(
    (path) =>
      !used.some(
        (other) => other === path || inside(path, other) || inside(other, path),
      ),
  );
}

/** Assignments whose session is up: their terminals are stopped first. */
function liveSessions(store: Store, project: ProjectId): Assignment[] {
  return store.uow
    .read((tx) => tx.assignments.list(project))
    .filter(
      (a) =>
        a.status !== "released" &&
        !a.external &&
        a.runtime_ref !== null &&
        a.runtime_state !== "released",
    );
}

const label = (e: Employee) => `${e.id} ${e.name}`;

export async function runProjectDelete(
  args: readonly string[],
  io: CliIo,
  deps: ProjectDeleteDeps = {},
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  resolveGlobalActor(io);
  const { project: id, flags } = parse(args);
  const project = id as ProjectId;
  const dataDir = announceDataDir(io, flags.dataDir);
  const store = Store.open({ dataDir });
  try {
    const record = store.getProject(project);
    if (flags.archive && !record)
      throw new CliError(`项目 ${project} 不存在`, EXIT.usage);
    const execution =
      deps.execution ??
      (await terminalExecution(io, dataDir, null, project)).execution;
    const repoPath =
      record?.repo_path && inside(dataDir, record.repo_path)
        ? record.repo_path
        : undefined;
    const paths = flags.archive
      ? []
      : unshared(
          store,
          dataDir,
          project,
          await existingProjectPaths(dataDir, project, {
            execution,
            ...(repoPath ? { extra: [repoPath] } : {}),
          }),
        );
    const gate = record
      ? await loadProjectMergeGate(store, project, io, dataDir)
      : undefined;
    const repo =
      (await readBootstrapState(dataDir, project).catch(() => undefined))
        ?.repo ??
      (await readProjectNewState(dataDir, project).catch(() => undefined))
        ?.outputs.repo;
    if (!record && !paths.length && !repo)
      throw new CliError(`项目 ${project} 不存在`, EXIT.usage);

    // 1. What goes.
    const rows = record ? store.projectRowCounts(project) : [];
    const sessions = record ? liveSessions(store, project) : [];
    const staff = employeePlan(
      store.uow.read((tx) => tx.employees.list()),
      project,
    );
    // A record the domain rejects fails here, before anything changes.
    if (record && !flags.archive)
      store.uow.read((tx) =>
        employeeEffects(tx.employees.list(), project, globalActorIn(tx), {
          clock: systemClock,
          ids: DRY_IDS,
        }),
      );
    io.stdout(
      record
        ? `${flags.archive ? "停用" : "删除"}项目 ${project}（${record.name}${record.code ? `，代号 ${record.code}` : ""}）${record.archived_at ? `，已于 ${record.archived_at} 停用` : ""}：`
        : `项目 ${project} 的数据库记录已删，清理剩下的文件：`,
    );
    io.stdout(
      formatPreview({
        archive: flags.archive,
        record,
        rows,
        sessions,
        staff,
        gate: gate?.status !== undefined && gate.status !== "disabled",
        repo,
        paths,
        skipGithub: flags.skipGithub,
      }),
    );

    // 2. Typed confirmation.
    const typed =
      flags.confirm ??
      (io.promptLine
        ? (await io.promptLine(`输入项目编号 ${project} 确认：`)).trim()
        : undefined);
    if (typed === undefined)
      throw new CliError(
        "需要确认：在终端里运行并输入项目编号，或加 --confirm <项目编号>",
        EXIT.usage,
      );
    if (typed !== project)
      throw new CliError(
        `输入的是 ${JSON.stringify(typed)}，不是 ${project}；什么都没有改`,
        EXIT.usage,
      );

    const now = () => (deps.now?.() ?? new Date()).toISOString();
    if (record) {
      // 3. Out of every loop, sessions stopped, Tokens revoked.
      if (!record.archived_at) {
        const archived = store.setProjectArchived(project, now());
        if (!archived.ok)
          throw new CliError(
            formatCommandError("停用项目", project, archived.error),
            EXIT.failure,
          );
      }
      io.stdout("✓ 已停用：不再派工、合并");
      // Listed again now that nothing new starts: one may have come up while
      // the confirmation waited.
      const stop = deps.stop ?? stopAssignmentById;
      const stopped: string[] = [];
      for (let pass = 0; pass < 3; pass++) {
        const live = liveSessions(store, project).filter(
          (s) => !stopped.includes(s.id),
        );
        if (!live.length) break;
        for (const session of live) {
          try {
            await stop({
              store,
              io,
              project_id: project,
              assignment_id: session.id,
              dataDir,
            });
            stopped.push(session.id);
          } catch (error) {
            throw new CliError(
              `停止 ${session.id} 失败：${error instanceof Error ? error.message : String(error)}`,
              EXIT.failure,
              [
                `已停用的项目不会再派工；处理后重跑 cardigan project ${flags.archive ? "delete --archive" : "delete"} ${project}，从这一步接着做。`,
              ],
            );
          }
        }
      }
      const still = liveSessions(store, project).filter(
        (s) => !stopped.includes(s.id),
      );
      if (still.length)
        throw new CliError(
          `还有会话在启动：${still.map((s) => s.id).join("、")}`,
          EXIT.failure,
          [
            `等它们起来后重跑 cardigan project ${flags.archive ? "delete --archive" : "delete"} ${project}。`,
          ],
        );
      io.stdout(
        `✓ 会话：${stopped.length ? `已暂停 ${stopped.join("、")}` : "没有在运行的"}`,
      );
      io.stdout(`✓ Token：撤销 ${store.revokeProjectTokens(project)} 个`);
      if (flags.archive) {
        audit(store, "project_archived", { project, at: now() });
        io.stdout(
          `项目 ${project} 已停用，数据全部保留；恢复用 cardigan project restore ${project}。`,
        );
        return EXIT.ok;
      }

      // 4. Backup before anything is deleted.
      const backup = await backupDatabase(store, dataDir, project, now(), io);
      io.stdout(`✓ 数据库已备份：${backup}`);

      // 5. merge-gate.yaml section and executor.
      const removal = await removeMergeGateProject({
        project,
        dataDir,
        projects: store
          .listProjects()
          .map((p) => ({ id: p.id, base_branch: p.base_branch ?? "main" })),
        env: io.env,
      });
      if (removal.status === "invalid")
        throw new CliError(
          `merge-gate.yaml 未改动：${removal.errors.join("；")}`,
          EXIT.failure,
          [`处理后重跑 cardigan project delete ${project}，从这一步接着做。`],
        );
      // Push credentials go only as plain files no other project uses.
      const credentials: string[] = [];
      for (const credential of removal.status === "removed"
        ? removal.credentials
        : []) {
        const path = resolve(dataDir, credential);
        if (
          !paths.includes(path) &&
          (await lstat(path).then(
            (entry) => entry.isFile(),
            () => false,
          ))
        )
          credentials.push(path);
      }
      paths.push(...unshared(store, dataDir, project, credentials));
      io.stdout(
        `✓ 合并闸门：${removal.status === "removed" ? `已删本项目段${removal.executor ? `和执行器 ${removal.executor}` : ""}` : "没有本项目段"}`,
      );

      // 6. Deploy key on GitHub.
      await deployKey(io, dataDir, project, repo, flags.skipGithub, deps.run);

      // 7. Rows, employees and the audit event in one transaction.
      const deleted = store.uow.run((tx) => {
        const operator = globalActorIn(tx);
        const ports: EmployeeCommandPorts = {
          clock: systemClock,
          ids: tx.global_ids,
          roleTransferFacts: tx.employees.roleTransferFacts,
        };
        const plan = employeePlan(tx.employees.list(), project);
        for (const effect of employeeEffects(
          tx.employees.list(),
          project,
          operator,
          ports,
        ))
          persistEmployeeEffect(tx, effect);
        const at = now();
        const result = deleteProjectRows(store.database, project, at);
        tx.global_events.append({
          id: tx.global_ids.nextEventId(),
          seq: tx.global_ids.nextEventSequence(),
          type: "project_deleted",
          actor: globalEventActor(operator),
          payload: {
            project,
            name: record.name,
            code: record.code,
            backup,
            rows: result.deleted.reduce((sum, t) => sum + t.rows, 0),
            tables: result.deleted.length,
            employees_narrowed: plan.narrowed.map((e) => e.id),
            employees_deactivated: plan.deactivated.map((e) => e.id),
          },
          created_at: at,
        });
        return result;
      });
      io.stdout(
        `✓ 数据库：删了 ${deleted.deleted.length} 张表共 ${deleted.deleted.reduce((sum, t) => sum + t.rows, 0)} 行${deleted.devices ? `，${deleted.devices} 台设备不再登记本项目` : ""}；运行中的 server 不用重启`,
      );
      if (staff.narrowed.length || staff.deactivated.length)
        io.stdout(
          `✓ 员工：${[
            ...(staff.narrowed.length
              ? [`${staff.narrowed.map(label).join("、")} 去掉本项目`]
              : []),
            ...(staff.deactivated.length
              ? [
                  `${staff.deactivated.map(label).join("、")} 只服务本项目，已停用`,
                ]
              : []),
          ].join("；")}`,
        );
    } else
      await deployKey(io, dataDir, project, repo, flags.skipGithub, deps.run);

    // 8. Directories and files on this host.
    const files = await removeProjectPaths({
      dataDir,
      project,
      paths,
      execution,
    });
    io.stdout(
      `✓ 目录和文件：删了 ${files.removed.length} 处${files.left.length ? `，${files.left.length} 处没删掉` : ""}`,
    );
    for (const left of files.left)
      io.stdout(`    ${left.path}：${left.reason}`);
    if (repo)
      io.stdout(
        `GitHub 仓库 ${repo} 没有删；要删请所有者在 https://github.com/${repo}/settings 页底的 Danger Zone 操作。`,
      );
    io.stdout(
      files.left.length
        ? `项目 ${project} 已删除；上面没删掉的目录请手工处理。`
        : `项目 ${project} 已删除。`,
    );
    return files.left.length ? EXIT.failure : EXIT.ok;
  } finally {
    store.close();
  }
}

function formatPreview(input: {
  readonly archive: boolean;
  readonly record: ProjectRecord | undefined;
  readonly rows: readonly { readonly table: string; readonly rows: number }[];
  readonly sessions: readonly Assignment[];
  readonly staff: ReturnType<typeof employeePlan>;
  readonly gate: boolean;
  readonly repo: string | undefined;
  readonly paths: readonly string[];
  readonly skipGithub: boolean;
}): string {
  const lines: string[] = [];
  const total = input.rows.reduce((sum, t) => sum + t.rows, 0);
  if (input.record) {
    lines.push(
      `  会话：${input.sessions.length ? `暂停 ${input.sessions.map((s) => s.id).join("、")}` : "没有在运行的"}；撤销本项目全部 Token`,
    );
    if (input.archive) {
      lines.push(`  数据：${total} 行全部保留`);
      return lines.join("\n");
    }
    const top = [...input.rows]
      .sort((a, b) => b.rows - a.rows)
      .slice(0, 8)
      .map((t) => `${t.table} ${t.rows}`);
    lines.push(
      `  数据库：${input.rows.length} 张表共 ${total} 行（${top.join("、")}${input.rows.length > top.length ? " 等" : ""}）；先自动备份`,
    );
    if (input.gate) lines.push("  merge-gate.yaml：本项目段和它专用的执行器");
    const { narrowed, deactivated } = input.staff;
    if (narrowed.length)
      lines.push(`  员工去掉本项目：${narrowed.map(label).join("、")}`);
    if (deactivated.length)
      lines.push(
        `  员工只服务本项目，停用（项目列表不会变空成“不限项目”）：${deactivated.map(label).join("、")}`,
      );
  }
  if (input.repo)
    lines.push(
      input.skipGithub
        ? `  GitHub：不撤 ${input.repo} 上的部署密钥（--skip-github）；仓库不删`
        : `  GitHub：撤掉 ${input.repo} 上的部署密钥；仓库不删`,
    );
  lines.push(
    input.paths.length
      ? `  目录和文件：\n${input.paths.map((p) => `    ${p}`).join("\n")}`
      : "  目录和文件：没有",
  );
  return lines.join("\n");
}

async function deployKey(
  io: CliIo,
  dataDir: string,
  project: ProjectId,
  repo: string | undefined,
  skip: boolean,
  run: ToolRunner | undefined,
) {
  if (!repo) return;
  if (skip) {
    io.stdout(
      `… GitHub：没有撤部署密钥；请在 https://github.com/${repo}/settings/keys 删掉 cardigan-${project}`,
    );
    return;
  }
  try {
    const revoked = await revokeDeployKey({
      project,
      dataDir,
      repo,
      ...(run ? { run } : {}),
    });
    io.stdout(
      `✓ GitHub：${revoked.status === "revoked" ? `已撤掉 ${repo} 上的部署密钥（${revoked.id}）` : `${repo} 上没有本项目的部署密钥`}`,
    );
  } catch (error) {
    throw new CliError(
      `撤部署密钥失败：${error instanceof GithubBootstrapError ? error.message : String(error)}`,
      EXIT.failure,
      [
        `处理后重跑 cardigan project delete ${project}，从这一步接着做；主机 gh 用不了时加 --skip-github，再手工到 https://github.com/${repo}/settings/keys 删掉。`,
      ],
    );
  }
}

/**
 * `VACUUM INTO` a 0600 copy below `<data>/backups/project-delete/`, with
 * merge-gate.yaml beside it (the next step rewrites that file).
 */
async function backupDatabase(
  store: Store,
  dataDir: string,
  project: ProjectId,
  at: string,
  io: CliIo,
): Promise<string> {
  const dir = join(resolve(dataDir), "backups", "project-delete");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const stem = join(dir, `${project}-${at.replace(/[^0-9A-Za-z]/gu, "")}`);
  const file = `${stem}.db`;
  store.database.prepare("VACUUM INTO ?").run(file);
  await chmod(file, 0o600);
  const gate = await readTrustedConfigFile(
    mergeGateConfigPath({ env: io.env }),
  ).catch(() => undefined);
  if (gate !== undefined)
    await writeFile(`${stem}.merge-gate.yaml`, gate, {
      mode: 0o600,
      flag: "wx",
    });
  return file;
}

function audit(
  store: Store,
  type: "project_archived" | "project_restored",
  payload: { readonly project: ProjectId; readonly at: string },
) {
  store.uow.run((tx) =>
    tx.global_events.append({
      id: tx.global_ids.nextEventId(),
      seq: tx.global_ids.nextEventSequence(),
      type,
      actor: globalEventActor(globalActorIn(tx)),
      payload,
      created_at: payload.at,
    }),
  );
}

/** `cardigan project restore <p>`: an archived project back in every list. */
export async function runProjectRestore(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  resolveGlobalActor(io);
  const { project: id, flags } = parse(args);
  if (flags.archive || flags.skipGithub || flags.confirm !== undefined)
    throw new CliError("restore 只接受项目编号和 --data-dir", EXIT.usage, [
      USAGE,
    ]);
  const project = id as ProjectId;
  const dataDir = announceDataDir(io, flags.dataDir);
  const store = Store.open({ dataDir });
  try {
    const record = store.getProject(project);
    if (!record) throw new CliError(`项目 ${project} 不存在`, EXIT.usage);
    if (!record.archived_at) {
      io.stdout(`项目 ${project} 没有停用，不用恢复。`);
      return EXIT.ok;
    }
    const restored = store.setProjectArchived(project, null);
    if (!restored.ok)
      throw new CliError(
        formatCommandError("恢复项目", project, restored.error),
        EXIT.failure,
      );
    audit(store, "project_restored", {
      project,
      at: new Date().toISOString(),
    });
    const paused = store.uow.read((tx) => {
      const state = loadCommandState(tx, project);
      return state.assignments
        .filter(
          (a) =>
            a.scope === "work_item" &&
            a.status !== "released" &&
            pausedByHuman(state.events, a.id),
        )
        .map((a) => a.id);
    });
    io.stdout(
      [
        `项目 ${project} 已恢复，重新派工和合并。`,
        `常驻 PM 用 cardigan pm start --project ${project} 启动。`,
        ...(paused.length
          ? [
              `停用时暂停的指派：${paused.join("、")}；用 cardigan assignment start <A-n> --project ${project} 继续。`,
            ]
          : []),
      ].join("\n"),
    );
    return EXIT.ok;
  } finally {
    store.close();
  }
}
