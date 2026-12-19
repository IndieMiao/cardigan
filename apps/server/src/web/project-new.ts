import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { isProjectCode } from "@cardigan/domain";
import {
  BUILTIN_PROJECT_TEMPLATE_ID,
  listProjectNewStates,
  nextProjectNewStep,
  PROJECT_NEW_STEPS,
  type ProjectNewState,
  projectTemplateChoices,
  readBootstrapState,
  readProjectNewState,
  redactBootstrapText,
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

const createInput = z
  .object({
    name: z.string(),
    repo_url: z.string().optional(),
    code: z.string().optional(),
    template: z.string().optional(),
  })
  .strict();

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

  private async read(project: string): Promise<ProjectNewState> {
    const state = await readProjectNewState(this.dataDir, project).catch(
      () => undefined,
    );
    if (!state)
      throw new HttpRejection(404, "not_found", `没有新建项目 ${project}`);
    return state;
  }

  private async view(state: ProjectNewState): Promise<ProjectNewView> {
    const running = this.running.has(state.project);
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
          message: recorded?.message ?? null,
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
    const args = [
      name,
      ...(repo === undefined ? [] : ["--repo", repo]),
      ...(code === undefined ? [] : ["--code", code]),
      "--template",
      template ?? BUILTIN_PROJECT_TEMPLATE_ID,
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

  /** Run the command again for a stopped project: it continues at its step. */
  async retry(project: string): Promise<{ readonly project: ProjectNewView }> {
    const state = await this.read(project);
    if (state.finished_at !== undefined)
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目 ${project} 已建好，不需要重试`,
      );
    if (this.running.has(project))
      throw new HttpRejection(
        409,
        "illegal_transition",
        `项目 ${project} 正在新建，没有重复启动`,
      );
    this.errors.delete(project);
    const started = Date.now();
    this.track(
      project,
      this.launch(["--id", project, state.input.name], this.dataDir),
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
 * (`{name, repo_url?, code?, template?}`), `GET …/:project` and
 * `POST …/:project/retry`.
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
  const match = /^\/([^/]+)(?:\/(retry))?$/u.exec(rest);
  const project = decodeURIComponent(match?.[1] ?? "");
  if (match === null || !PROJECT.test(project))
    throw new HttpRejection(404, "not_found", "not found");
  if (match[2] === undefined) {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, { project: await runs.get(project) });
    return;
  }
  if (req.method !== "POST") methodNotAllowed(["POST"]);
  const body = await readJsonBody(req);
  if (body && typeof body === "object" && Object.keys(body).length > 0)
    invalid("重试不需要参数");
  c.authorize();
  sendJson(res, 200, await runs.retry(project));
}
