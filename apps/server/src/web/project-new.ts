import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { isProjectCode } from "@cardigan/domain";
import {
  BUILTIN_PROJECT_TEMPLATE_ID,
  listProjectNewStates,
  nextProjectNewStep,
  PROJECT_NEW_STEPS,
  type ProjectNewStaffChoice,
  type ProjectNewStaffFacts,
  type ProjectNewState,
  planProjectNewStaff,
  projectTemplateChoices,
  projectTemplateVersion,
  readBootstrapState,
  readProjectNewLock,
  readProjectNewStaffFacts,
  readProjectNewState,
  redactBootstrapText,
  STANDING_SEATS,
  type StandingSeat,
} from "@cardigan/host";
import type { Store } from "@cardigan/store";
import { z } from "zod";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";

/**
 * C-1043: 设置 → 高级 → 新建项目. The page runs the very command a person
 * types, `cardigan project new`, in the background, and shows the progress
 * file that command keeps (packages/host/src/project-new.ts), so the terminal
 * and the page share one flow and one record. A failed or waiting step is
 * continued by running the command again (“重试”), which picks up at that
 * step. Only the administrator's session reaches these routes.
 */

/** One background run of `cardigan project new`. */
export interface ProjectNewProcess {
  /** Settles when the command ends; `output` is its last lines, unredacted. */
  readonly exited: Promise<{
    readonly code: number | null;
    readonly output: string;
  }>;
}

/** Starts `cardigan project new <args…>` against this server's data directory. */
export type ProjectNewLauncher = (
  args: readonly string[],
  dataDir: string,
) => ProjectNewProcess;

/** How long a create waits for the command to open its progress record. */
const OPEN_TIMEOUT_MS = 30_000;
const OPEN_POLL_MS = 200;
/** Command output kept per run, for a refusal before any step ran. */
const OUTPUT_LIMIT = 16 * 1024;
const NAME_LIMIT = 80;
const URL_LIMIT = 500;

/** The CLI next to this server: `apps/cli/dist/bin.js` in a checkout or release. */
export function cliBinPath(): string {
  return fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url));
}

/**
 * The default launcher: a child of this server process (stopped with it; a
 * rerun continues where it stopped). Agent credentials are dropped from the
 * environment, so the command runs as the person, as in a terminal.
 */
export function spawnProjectNew(
  args: readonly string[],
  dataDir: string,
): ProjectNewProcess {
  const env = { ...process.env };
  delete env.CARDIGAN_TOKEN;
  delete env.MCP_TOKEN;
  const child = spawn(
    process.execPath,
    [cliBinPath(), "project", "new", ...args, "--data-dir", dataDir],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const keep = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  return {
    exited: new Promise((done) => {
      child.on("error", (error) => {
        keep(Buffer.from(`\n${error.message}\n`));
        done({ code: null, output });
      });
      child.on("close", (code) => done({ code, output }));
    }),
  };
}

export type ProjectNewStepStatus =
  | "done"
  | "failed"
  | "waiting"
  | "running"
  | "pending";

export interface ProjectNewView {
  readonly project: string;
  readonly name: string;
  readonly code: string;
  readonly repo_url: string | null;
  readonly template: string | null;
  readonly from: string | null;
  readonly running: boolean;
  readonly finished_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  /** Why the last run stopped before recording any step (redacted). */
  readonly error: string | null;
  /** While the App step waits: where the owner installs the GitHub App. */
  readonly install_url: string | null;
  /**
   * C-1045 staffing: what was asked for (`--employees`, `--pm-office`, …)
   * and whether step 8 has recorded the choice; until then a retry may
   * still change it.
   */
  readonly staff: {
    readonly recorded: boolean;
    readonly employees: readonly string[] | null;
    readonly pm_office: string | null;
    readonly pm_ops: string | null;
    readonly host_ops: string | null;
  };
  readonly steps: readonly {
    readonly key: string;
    readonly label: string;
    readonly status: ProjectNewStepStatus;
    readonly message: string | null;
    readonly at: string | null;
  }[];
}

/** The last meaningful line of a command's output, redacted and bounded. */
function lastReason(output: string): string {
  const lines = redactBootstrapText(output)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("数据目录："));
  const errors = lines.filter((line) => /^(✗|错误|Error)/u.test(line));
  const line = errors.at(-1) ?? lines.at(-1) ?? "命令没有输出就结束了";
  const text = line.replace(/^(✗|错误[:：]|Error:)\s*/u, "");
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

const ID = z.string().max(40);
const staffInput = z
  .object({
    employees: z.array(ID).max(500),
    pm_office: ID.nullable(),
    pm_ops: ID.nullable(),
    host_ops: ID.nullable(),
  })
  .strict();
type StaffInput = z.infer<typeof staffInput>;

const createInput = z
  .object({
    name: z.string(),
    repo_url: z.string().optional(),
    code: z.string().optional(),
    template: z.string().optional(),
    staff: staffInput.optional(),
  })
  .strict();
const retryInput = z.object({ staff: staffInput.optional() }).strict();

/** C-1045 staffing as the page offers it: who may join, who may hold a seat. */
export interface ProjectNewStaffOptions {
  /** Active employees of the project's roles that the project would add. */
  readonly employees: readonly {
    readonly id: string;
    readonly name: string;
    readonly role_id: string;
    /** Chosen by the default rule (the command's, C-1045). */
    readonly selected: boolean;
  }[];
  readonly seats: readonly {
    readonly key: StandingSeat;
    readonly label: string;
    readonly candidates: readonly {
      readonly id: string;
      readonly name: string;
    }[];
    /** The default rule's holder; null when it cannot choose. */
    readonly selected: string | null;
  }[];
}

/** Roles of a project still to be set up: from its template or source project. */
function plannedRoles(
  store: Store,
  source: { readonly template?: string; readonly from?: string },
): Set<string> {
  if (source.from !== undefined)
    return new Set(readProjectNewStaffFacts(store, source.from).roles);
  const template = source.template ?? BUILTIN_PROJECT_TEMPLATE_ID;
  try {
    return new Set(
      projectTemplateVersion(store, template).content.roles.map(
        (role) => role.role_id,
      ),
    );
  } catch {
    invalid(`项目模板 ${template} 不存在或已停用`);
  }
}

/**
 * The planner's facts. Before step “角色和项目偏好” the project has no roles
 * yet, so its template's (or source project's) roles stand in.
 */
function staffFacts(
  store: Store,
  project: string,
  source: { readonly template?: string; readonly from?: string },
  rolesReady: boolean,
): ProjectNewStaffFacts {
  const facts = readProjectNewStaffFacts(store, project);
  return rolesReady ? facts : { ...facts, roles: plannedRoles(store, source) };
}

function defaultStaff(facts: ProjectNewStaffFacts) {
  const planned = planProjectNewStaff(facts);
  return planned.ok ? planned.plan : planned.partial;
}

function staffOptions(facts: ProjectNewStaffFacts): ProjectNewStaffOptions {
  const plan = defaultStaff(facts);
  const active = facts.employees
    .filter((e) => e.status === "active")
    .sort(
      (a, b) =>
        Number(a.id.slice(2)) - Number(b.id.slice(2)) ||
        a.id.localeCompare(b.id),
    );
  const add = new Set(plan?.add ?? []);
  return {
    employees: active
      .filter(
        (e) =>
          facts.roles.has(e.role_id) &&
          (e.projects ?? []).length > 0 &&
          !(e.projects ?? []).includes(facts.project),
      )
      .map((e) => ({
        id: e.id,
        name: e.name,
        role_id: e.role_id,
        selected: add.has(e.id),
      })),
    seats: STANDING_SEATS.map((spec) => ({
      key: spec.key,
      label: spec.label,
      candidates: active
        .filter((e) => e.role_id === spec.role && !facts.external.has(e.id))
        .map((e) => ({ id: e.id, name: e.name })),
      selected: plan?.seats[spec.key] ?? null,
    })),
  };
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The command's staffing flags for what the page chose. A value equal to
 * the default rule's is left out, so the command decides it the same way a
 * plain `cardigan project new` would (and records its reason); a value the
 * record already carries is always passed, so a retry changes it on
 * purpose. Wrong choices are refused here, before the command starts.
 */
function staffArgs(
  facts: ProjectNewStaffFacts,
  given: StaffInput | undefined,
  recorded: ProjectNewStaffChoice = {},
): string[] {
  if (given === undefined) return [];
  const args: string[] = [];
  const effective: {
    employees?: readonly string[];
    pm_office?: string;
    pm_ops?: string;
    host_ops?: string;
  } = { ...recorded };
  const employees = [...new Set(given.employees)];
  if (
    !sameSet(employees, defaultStaff(facts)?.add ?? []) ||
    recorded.employees !== undefined
  ) {
    // Nobody ticked: only the chosen seat holders join.
    const list = employees.length
      ? employees
      : STANDING_SEATS.map((spec) => given[spec.key]).filter(
          (id): id is string => typeof id === "string",
        );
    if (!list.length) invalid("至少选一名员工");
    args.push("--employees", list.join(","));
    effective.employees = list;
  }
  // Seat by seat, as the command decides them: PM Ops' default depends on
  // the PM Office, and every default on who joins.
  const pinned = new Set<StandingSeat>();
  const pin = (seat: StandingSeat, chosen: string) => {
    pinned.add(seat);
    effective[seat] = chosen;
  };
  for (const spec of STANDING_SEATS) {
    const chosen = given[spec.key] ?? undefined;
    if (chosen === undefined) continue;
    const planned = planProjectNewStaff(facts, effective);
    const fallback = (planned.ok ? planned.plan : planned.partial)?.seats[
      spec.key
    ];
    if (chosen === fallback && recorded[spec.key] === undefined) continue;
    pin(spec.key, chosen);
  }
  // C-1050: a seat passed later can still move an earlier default (a chosen
  // PM Ops joins and may outrank the PM Office), so check the command's
  // final decision and pass every seat it would decide otherwise, until it
  // decides each one as chosen.
  for (;;) {
    const checked = planProjectNewStaff(facts, effective);
    if (!checked.ok) invalid(checked.problems.join("；"));
    const moved = STANDING_SEATS.filter((spec) => {
      const chosen = given[spec.key] ?? undefined;
      return (
        chosen !== undefined &&
        !pinned.has(spec.key) &&
        checked.plan.seats[spec.key] !== chosen
      );
    });
    if (!moved.length) break;
    for (const spec of moved) pin(spec.key, given[spec.key] as string);
  }
  for (const spec of STANDING_SEATS) {
    const chosen = effective[spec.key];
    if (pinned.has(spec.key) && chosen !== undefined)
      args.push(`--${spec.flag}`, chosen);
  }
  return args;
}

function invalid(message: string): never {
  throw new HttpRejection(400, "validation_failed", message);
}

/** The runs this server started, by project; and why the last one stopped early. */
export class ProjectNewRuns {
  private readonly running = new Map<string, ProjectNewProcess>();
  /** Names whose create is waiting for its progress record. */
  private readonly opening = new Set<string>();
  private readonly errors = new Map<string, string>();

  constructor(
    private readonly dataDir: string,
    private readonly launch: ProjectNewLauncher = spawnProjectNew,
    private readonly timing = {
      openTimeoutMs: OPEN_TIMEOUT_MS,
      pollMs: OPEN_POLL_MS,
    },
  ) {}

  async list(): Promise<ProjectNewView[]> {
    const states = await listProjectNewStates(this.dataDir);
    return Promise.all(states.map((state) => this.view(state)));
  }

  async get(project: string): Promise<ProjectNewView> {
    const state = await this.read(project);
    return this.view(state);
  }

  /** Staffing choices for a project about to be created from `template`. */
  createStaff(
    store: Store,
    template: string | undefined,
  ): ProjectNewStaffOptions {
    return staffOptions(
      staffFacts(store, "", { ...(template ? { template } : {}) }, false),
    );
  }

  /** Staffing choices for a stopped record whose step 8 has not chosen yet. */
  async recordStaff(
    store: Store,
    project: string,
  ): Promise<ProjectNewStaffOptions> {
    const state = await this.read(project);
    return staffOptions(this.recordFacts(store, state));
  }

  private recordFacts(store: Store, state: ProjectNewState) {
    const { template, from } = state.input;
    return staffFacts(
      store,
      state.project,
      {
        ...(template === undefined ? {} : { template }),
        ...(from === undefined ? {} : { from }),
      },
      state.steps.setup?.status === "done",
    );
  }

  private async read(project: string): Promise<ProjectNewState> {
    const state = await readProjectNewState(this.dataDir, project).catch(
      () => undefined,
    );
    if (!state)
      throw new HttpRejection(404, "not_found", `没有新建项目 ${project}`);
    return state;
  }

  /** Running: started here, or holding the command's lock (C-1049). */
  private async isRunning(project: string): Promise<boolean> {
    return (
      this.running.has(project) ||
      (await readProjectNewLock(this.dataDir, project)) !== undefined
    );
  }

  private async view(state: ProjectNewState): Promise<ProjectNewView> {
    const running = await this.isRunning(state.project);
    const next = nextProjectNewStep(state);
    let install_url: string | null = null;
    if (next === "app" && state.finished_at === undefined) {
      const app = (
        await readBootstrapState(this.dataDir, state.project).catch(
          () => undefined,
        )
      )?.app;
      if (app?.status === "missing")
        install_url =
          app.install_url ??
          `https://github.com/apps/${app.slug ?? "app"}/installations/new`;
    }
    return {
      project: state.project,
      name: state.input.name,
      code: state.input.code,
      repo_url: state.input.repo_url ?? null,
      template: state.input.template ?? null,
      from: state.input.from ?? null,
      running,
      finished_at: state.finished_at ?? null,
      created_at: state.created_at,
      updated_at: state.updated_at,
      error: running ? null : (this.errors.get(state.project) ?? null),
      install_url,
      staff: {
        recorded: state.outputs.staff !== undefined,
        employees: state.input.employees ?? null,
        pm_office: state.input.pm_office ?? null,
        pm_ops: state.input.pm_ops ?? null,
        host_ops: state.input.host_ops ?? null,
      },
      steps: PROJECT_NEW_STEPS.map(({ key, label }) => {
        const recorded = state.steps[key];
        const status: ProjectNewStepStatus =
          recorded?.status === "done"
            ? "done"
            : key !== next
              ? "pending"
              : install_url !== null
                ? "waiting"
                : running
                  ? "running"
                  : (recorded?.status ?? "pending");
        return {
          key,
          label,
          status,
          // A step running again has no result yet; its last one is stale.
          message: status === "running" ? null : (recorded?.message ?? null),
          at: recorded?.at ?? null,
        };
      }),
    };
  }

  /** Start a new project; resolves once the command has opened its record. */
  async create(
    store: Store,
    body: unknown,
  ): Promise<{ readonly project: ProjectNewView }> {
    const parsed = createInput.safeParse(body);
    if (!parsed.success) invalid("提交的内容不完整，请刷新页面后重试");
    const name = parsed.data.name.trim();
    const repo = parsed.data.repo_url?.trim() || undefined;
    const code = parsed.data.code?.trim() || undefined;
    const template = parsed.data.template?.trim() || undefined;
    if (!name) invalid("请填写项目名");
    if (name.length > NAME_LIMIT) invalid(`项目名最长 ${NAME_LIMIT} 个字符`);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
    if (/[\u0000-\u001f\u007f]/u.test(name)) invalid("项目名不能含控制字符");
    if (name.startsWith("-")) invalid("项目名不能以短横线开头");
    if (repo !== undefined) {
      if (repo.length > URL_LIMIT || /\s/u.test(repo) || repo.startsWith("-"))
        invalid("仓库地址不合法");
    }
    if (code !== undefined && !isProjectCode(code))
      invalid("代号是 3～4 位大写字母或数字，以字母开头");
    // Only a switched-on template, as the page lists (C-1044).
    if (
      template !== undefined &&
      !projectTemplateChoices(store).some((t) => t.id === template)
    )
      invalid(`项目模板 ${template} 不存在或已停用`);
    const earlier = (await listProjectNewStates(this.dataDir)).find(
      (state) => state.input.name === name,
    );
    if (earlier)
      throw new HttpRejection(
        409,
        "illegal_transition",
        earlier.finished_at === undefined
          ? `项目名 ${name} 正在新建（项目 ${earlier.project}），在下方继续`
          : `项目名 ${name} 已用于项目 ${earlier.project}，换一个项目名`,
      );
    if (this.opening.has(name))
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目名 ${name} 正在新建，稍后刷新`,
      );
    const staff = staffArgs(
      staffFacts(store, "", { ...(template ? { template } : {}) }, false),
      parsed.data.staff,
    );
    const args = [
      name,
      ...(repo === undefined ? [] : ["--repo", repo]),
      ...(code === undefined ? [] : ["--code", code]),
      "--template",
      template ?? BUILTIN_PROJECT_TEMPLATE_ID,
      ...staff,
    ];
    this.opening.add(name);
    try {
      const started = Date.now();
      const run = this.launch(args, this.dataDir);
      let ended: { code: number | null; output: string } | undefined;
      void run.exited.then((result) => {
        ended = result;
      });
      const deadline = Date.now() + this.timing.openTimeoutMs;
      for (;;) {
        const state = (await listProjectNewStates(this.dataDir)).find(
          (s) => s.input.name === name,
        );
        if (state) {
          this.track(state.project, run, started);
          return { project: await this.view(state) };
        }
        if (ended)
          throw new HttpRejection(
            409,
            "project_new_rejected",
            lastReason(ended.output),
          );
        if (Date.now() > deadline)
          throw new HttpRejection(
            504,
            "unavailable",
            "新建项目的命令没有及时开始，稍后刷新查看",
          );
        await new Promise((done) => setTimeout(done, this.timing.pollMs));
      }
    } finally {
      this.opening.delete(name);
    }
  }

  /**
   * Run the command again for a stopped project: it continues at its step,
   * with the staffing recorded in its progress file. Until step 8 recorded
   * one, `staff` may change it (C-1045 lets a rerun add the flags).
   */
  async retry(
    store: Store,
    project: string,
    staff?: StaffInput,
  ): Promise<{ readonly project: ProjectNewView }> {
    const state = await this.read(project);
    if (state.finished_at !== undefined)
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目 ${project} 已建好，不需要重试`,
      );
    if (await this.isRunning(project))
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目 ${project} 正在新建，没有重复启动`,
      );
    if (staff !== undefined && state.outputs.staff !== undefined)
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目 ${project} 的员工和常驻已经定了，续做时不能改`,
      );
    const { employees, pm_office, pm_ops, host_ops } = state.input;
    const flags = staffArgs(this.recordFacts(store, state), staff, {
      ...(employees === undefined ? {} : { employees }),
      ...(pm_office === undefined ? {} : { pm_office }),
      ...(pm_ops === undefined ? {} : { pm_ops }),
      ...(host_ops === undefined ? {} : { host_ops }),
    });
    this.errors.delete(project);
    const started = Date.now();
    this.track(
      project,
      this.launch(["--id", project, state.input.name, ...flags], this.dataDir),
      started,
    );
    return { project: await this.view(state) };
  }

  private track(
    project: string,
    run: ProjectNewProcess,
    started: number,
  ): void {
    this.running.set(project, run);
    void run.exited.then(async ({ code, output }) => {
      if (this.running.get(project) !== run) return;
      this.running.delete(project);
      if (code === 0) return;
      // A refusal before any step ran leaves the record as it was; keep why.
      const state = await readProjectNewState(this.dataDir, project).catch(
        () => undefined,
      );
      const recorded = state ? Date.parse(state.updated_at) : 0;
      if (!state || !(recorded >= started))
        this.errors.set(project, lastReason(output));
    });
  }
}

export interface ProjectNewContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly runs: ProjectNewRuns;
  /** The path after `/api/project-new`. */
  readonly rest: string;
  /** The active administrator's session, or a throw. */
  readonly authorize: () => unknown;
}

const PROJECT = /^[a-z0-9][a-z0-9._-]*$/u;

/**
 * `GET /api/project-new` (every record), `POST /api/project-new`
 * (`{name, repo_url?, code?, template?, staff?}`), `GET …/:project`,
 * `GET …/:project/staff` and `POST …/:project/retry` (`{staff?}`).
 */
export async function serveProjectNew(c: ProjectNewContext): Promise<void> {
  const { req, res, rest, runs } = c;
  c.authorize();
  if (rest === "" || rest === "/") {
    if (req.method === "GET") {
      sendJson(res, 200, { projects: await runs.list() });
      return;
    }
    if (req.method !== "POST") methodNotAllowed(["GET", "POST"]);
    const body = await readJsonBody(req);
    c.authorize();
    sendJson(res, 200, await runs.create(c.store, body));
    return;
  }
  const match = /^\/([^/]+)(?:\/(retry|staff))?$/u.exec(rest);
  const project = decodeURIComponent(match?.[1] ?? "");
  if (match === null || !PROJECT.test(project))
    throw new HttpRejection(404, "not_found", "not found");
  if (match[2] === undefined) {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, { project: await runs.get(project) });
    return;
  }
  if (match[2] === "staff") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, await runs.recordStaff(c.store, project));
    return;
  }
  if (req.method !== "POST") methodNotAllowed(["POST"]);
  const parsed = retryInput.safeParse(await readJsonBody(req));
  if (!parsed.success) invalid("提交的内容不完整，请刷新页面后重试");
  c.authorize();
  sendJson(res, 200, await runs.retry(c.store, project, parsed.data.staff));
}

/**
 * `GET /api/project-new-staff?template=<id>`: the staffing a new project
 * from that template gets by default, and who may be chosen instead.
 */
export function serveProjectNewStaff(
  c: Omit<ProjectNewContext, "rest"> & { readonly url: URL },
): void {
  c.authorize();
  if (c.req.method !== "GET") methodNotAllowed(["GET"]);
  const template = c.url.searchParams.get("template")?.trim() || undefined;
  if (
    template !== undefined &&
    !projectTemplateChoices(c.store).some((t) => t.id === template)
  )
    invalid(`项目模板 ${template} 不存在或已停用`);
  sendJson(c.res, 200, c.runs.createStaff(c.store, template));
}
