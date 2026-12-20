import { spawn } from "node:child_process";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { githubProxyFetch } from "./github-proxy-fetch.js";
import { secureCredentialFile } from "./merge-push-config.js";
import { redactSecrets } from "./wake-preparation.js";

/**
 * C-1041: GitHub repository bootstrap for a new project.
 *
 * Without a repository address it creates a private repository under the
 * account the host `gh` is logged in to; with one it attaches to it. Either
 * way it adds a writable deploy key, pins github.com's SSH host keys, pushes
 * the initial commit (README and the check workflow) or only the workflow when
 * it is missing, proves the key can push, and checks whether the GitHub App
 * covers the repository.
 *
 * Tokens never pass through here: `gh` keeps its own login and is only asked
 * to call the API; the App JWT lives in memory for a request. Everything that
 * leaves (errors, progress, state) goes through {@link redactBootstrapText}. Every
 * step is idempotent and recorded in a state file, so an interrupted run
 * continues where it stopped and never recreates what it already created.
 */

export const GITHUB_BOOTSTRAP_STEPS = [
  "account",
  "repo",
  "deploy_key",
  "known_hosts",
  "workflow",
  "app",
] as const;
export type GithubBootstrapStep = (typeof GITHUB_BOOTSTRAP_STEPS)[number];

export const CHECK_WORKFLOW_PATH = ".github/workflows/cardigan-check.yml";
export const CHECK_STEP_NAMES = [
  "install",
  "build",
  "test",
  "lint",
  "deps",
  "e2e",
] as const;
export type CheckStepCommands = Partial<
  Record<(typeof CHECK_STEP_NAMES)[number], string>
>;
/**
 * Every step `true`: what a repository with nothing to install or build yet
 * runs, so its first merge check passes. The one copy (C-1042#3): project
 * templates start blank from it and the bootstrap commits it.
 */
export const BLANK_CHECK_COMMANDS: Readonly<
  Record<(typeof CHECK_STEP_NAMES)[number], string>
> = Object.freeze(
  Object.fromEntries(CHECK_STEP_NAMES.map((step) => [step, "true"])) as Record<
    (typeof CHECK_STEP_NAMES)[number],
    string
  >,
);

/**
 * Body of docs/templates/cardigan-check.yml below its usage comment; a test
 * keeps the two identical. The six check commands are replaced on render.
 */
export const CHECK_WORKFLOW_TEMPLATE = `name: Cardigan check
run-name: cardigan/\${{ inputs.card }}/\${{ inputs.delivery }}/\${{ inputs.attempt }}/\${{ inputs.kind }}/\${{ inputs.sha }}/\${{ inputs.tree }}
on:
  workflow_dispatch:
    inputs:
      sha:
        required: true
        type: string
      tree:
        required: true
        type: string
      card:
        required: true
        type: string
      delivery:
        required: true
        type: string
      attempt:
        required: true
        type: string
      kind:
        required: true
        type: choice
        options: [merge_check, precheck]
      # Sent only when the executor sets scoped_checks: true; this template
      # accepts and ignores them, so every check runs in full.
      merge_tier:
        required: false
        type: string
        default: single
      scope:
        required: false
        type: string
        default: full
      affected_paths:
        required: false
        type: string
        default: ''
      skip_checks:
        required: false
        type: string
        default: ''
permissions:
  contents: read
# Cardigan owns capacity, exclusion and cancellation; do not add concurrency.
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: Checkout candidate
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: \${{ inputs.sha }}
          persist-credentials: false
      - name: Verify candidate identity
        env:
          EXPECTED_SHA: \${{ inputs.sha }}
          EXPECTED_TREE: \${{ inputs.tree }}
        run: |
          [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]]
          [[ "$EXPECTED_TREE" =~ ^[0-9a-f]{40}$ ]]
          test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"
          test "$(git rev-parse 'HEAD^{tree}')" = "$EXPECTED_TREE"
      - name: Setup Node
        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 24
      - name: install
        run: npm install --global corepack && corepack enable && pnpm install --frozen-lockfile
      - name: build
        run: pnpm build
      - name: test
        run: pnpm test
      - name: lint
        run: pnpm lint
      - name: deps
        run: 'true'
      - name: e2e
        run: 'true'
`;

const WORKFLOW_HEADER = [
  "# Cardigan 合并检查工作流，由 cardigan project github-bootstrap 生成。",
  "# 只改 install/build/test/lint/deps/e2e 六步的 run；增删、改名或调整步骤",
  "# 必须同时改主机 merge-gate.yaml 里本项目执行器的 step_contract。",
].join("\n");

/** Single-line commands only; a step this repository has no use for runs `true`. */
export function renderCheckWorkflow(
  commands: CheckStepCommands = BLANK_CHECK_COMMANDS,
): string {
  let body = CHECK_WORKFLOW_TEMPLATE;
  for (const step of CHECK_STEP_NAMES) {
    const command = commands[step] ?? BLANK_CHECK_COMMANDS[step];
    if (!command.trim() || /[\r\n\0]/u.test(command))
      throw new Error(`检查命令 ${step} 必须是非空的一行`);
    const pattern = new RegExp(
      `(\\n      - name: ${step}\\n        run: )[^\\n]*\\n`,
      "u",
    );
    if (!pattern.test(body)) throw new Error(`模板缺少检查步骤 ${step}`);
    body = body.replace(pattern, (_m, head: string) => {
      return `${head}${yamlScalar(command)}\n`;
    });
  }
  return `${WORKFLOW_HEADER}\n${body}`;
}
/** Single-quoted YAML scalar: no escapes are interpreted inside. */
const yamlScalar = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * Strip anything shaped like a token, JWT, private key or credential URL from
 * text that leaves this module (errors, progress, state, events).
 */
export function redactBootstrapText(text: string): string {
  return redactSecrets(text).replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    "***",
  );
}

/** One-line, redacted, bounded excerpt of a tool's error output. */
function excerpt(text: string, limit = 300): string {
  const line = redactBootstrapText(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" / ");
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

export class GithubBootstrapError extends Error {
  constructor(
    readonly step: GithubBootstrapStep,
    message: string,
  ) {
    super(redactBootstrapText(message));
    this.name = "GithubBootstrapError";
  }
}

export interface ToolResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
/** Runs one external program without a shell; never rejects on a non-zero exit. */
export type ToolRunner = (
  file: string,
  args: readonly string[],
  options?: {
    readonly input?: string;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  },
) => Promise<ToolResult>;

const OUTPUT_LIMIT = 4 * 1024 * 1024;
export const runTool: ToolRunner = (file, args, options = {}) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 120_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > OUTPUT_LIMIT) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 65536) stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\n超时` : stderr,
      });
    });
  });

interface ApiResponse {
  readonly status: number;
  readonly data: unknown;
}

/** `gh api` through the host's own login; the token never reaches us. */
async function ghApi(
  run: ToolRunner,
  step: GithubBootstrapStep,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  let result: ToolResult;
  try {
    result = await run(
      "gh",
      [
        "api",
        "--method",
        method,
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
        path,
        ...(body === undefined ? [] : ["--input", "-"]),
      ],
      {
        ...(body === undefined ? {} : { input: JSON.stringify(body) }),
        // Never prompt, never page, never print colour codes.
        env: { GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", NO_COLOR: "1" },
        timeoutMs: 60_000,
      },
    );
  } catch (error) {
    const missing =
      error instanceof Error && "code" in error && error.code === "ENOENT";
    throw new GithubBootstrapError(
      step,
      missing
        ? "主机上没有 gh 命令：先安装 GitHub CLI 并用所有者账号 gh auth login"
        : "无法启动 gh",
    );
  }
  if (result.code === 0) {
    const text = result.stdout.trim();
    try {
      return { status: 200, data: text ? JSON.parse(text) : null };
    } catch {
      throw new GithubBootstrapError(step, "gh api 返回的不是 JSON");
    }
  }
  const status = /\(HTTP (\d{3})\)/u.exec(result.stderr)?.[1];
  if (status) {
    let data: unknown = null;
    try {
      data = JSON.parse(result.stdout);
    } catch {}
    return { status: Number(status), data };
  }
  throw new GithubBootstrapError(
    step,
    /auth login|not logged|authentication/iu.test(result.stderr)
      ? "主机上的 gh 没有登录：用所有者账号运行 gh auth login（需要 repo 权限）"
      : `gh 调用失败：${excerpt(result.stderr) || `退出码 ${result.code}`}`,
  );
}

const field = (data: unknown, key: string): unknown =>
  data && typeof data === "object"
    ? (data as Record<string, unknown>)[key]
    : undefined;
const apiMessage = (data: unknown) => {
  const message = field(data, "message");
  return typeof message === "string" ? `：${excerpt(message, 160)}` : "";
};

export interface GithubRepoRef {
  readonly owner: string;
  readonly name: string;
}
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/u;
export const validRepoName = (name: string) =>
  REPO_NAME.test(name) && !name.endsWith(".git") && ![".", ".."].includes(name);

/** `git@github.com:o/r(.git)`, `ssh://git@github.com/o/r(.git)` or `https://github.com/o/r(.git)`. */
export function parseGithubRepoUrl(url: string): GithubRepoRef {
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u.exec(
      url.trim(),
    );
  const owner = match?.[1],
    name = match?.[2];
  if (!owner || !name || !OWNER.test(owner) || !validRepoName(name))
    throw new GithubBootstrapError(
      "repo",
      "仓库地址必须是 GitHub 仓库，例如 git@github.com:<账号>/<仓库>.git 或 https://github.com/<账号>/<仓库>",
    );
  return { owner, name };
}
export const sshRemote = (repo: GithubRepoRef) =>
  `git@github.com:${repo.owner}/${repo.name}.git`;

/** Holds no secret by construction (paths, ids, links); written 0600 anyway. */
export interface GithubBootstrapState {
  readonly version: 1;
  readonly project: string;
  /** `owner/name` this bootstrap created; a rerun continues instead of refusing. */
  created_repo?: string;
  repo?: string;
  base_branch?: string;
  deploy_key_id?: number;
  workflow?: "committed" | "present";
  /**
   * Commands of the workflow this bootstrap committed: the caller's, or all
   * `true` because the repository had nothing they could build yet.
   */
  checks?: "given" | "blank";
  initial_commit?: string;
  app?: {
    readonly app_id: number;
    /** Relative to the data directory. */
    readonly private_key_file: string;
    slug?: string;
    status: "covered" | "missing";
    installation_id?: number;
    install_url?: string;
    checked_at?: string;
  };
  steps: Partial<Record<GithubBootstrapStep, string>>;
}

const PROJECT = /^[a-z0-9][a-z0-9._-]*$/u;
/** Relative to the data directory, as merge-gate.yaml `push` expects. */
export function bootstrapPaths(project: string) {
  if (!PROJECT.test(project)) throw new Error("项目编号无效");
  return {
    state: join("github-bootstrap", `${project}.json`),
    keyFile: join("merge-gate", `${project}.deploy-key`),
    knownHostsFile: join("merge-gate", `${project}.known_hosts`),
  };
}

async function privateDir(root: string, path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (let dir = path; dir.startsWith(root); dir = dirname(dir)) {
    if (dir === root) break;
    const entry = await lstat(dir);
    if (!entry.isDirectory()) throw new Error("凭据目录不是目录");
    if ((entry.mode & 0o7777) !== 0o700) await chmod(dir, 0o700);
  }
}
/** Atomic 0600 write below the data directory (never through a link). */
async function writePrivate(dataDir: string, name: string, content: string) {
  const root = resolve(dataDir),
    file = resolve(root, name);
  await privateDir(root, dirname(file));
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, content, { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}

export async function readBootstrapState(
  dataDir: string,
  project: string,
): Promise<GithubBootstrapState | undefined> {
  const file = resolve(dataDir, bootstrapPaths(project).state);
  let text: string;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
  const state = JSON.parse(text) as GithubBootstrapState;
  if (state?.version !== 1 || state.project !== project)
    throw new Error("GitHub 引导进度文件无效");
  return state;
}
export async function writeBootstrapState(
  dataDir: string,
  state: GithubBootstrapState,
) {
  await writePrivate(
    dataDir,
    bootstrapPaths(state.project).state,
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

// ---- GitHub App (host App credentials, JWT in memory only) ----

export interface GithubAppCredentials {
  readonly appId: number;
  /** Relative to the data directory, 0600, as merge-gate executors use. */
  readonly privateKeyFile: string;
}
export type AppCoverage =
  | {
      readonly status: "covered";
      readonly slug: string;
      readonly installationId: number;
    }
  | {
      readonly status: "missing";
      readonly slug: string;
      readonly installUrl: string;
    };

async function appJwt(
  dataDir: string,
  app: GithubAppCredentials,
  now: number,
): Promise<string> {
  const path = await secureCredentialFile(dataDir, app.privateKeyFile);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let pem: Buffer;
  try {
    pem = await handle.readFile();
  } finally {
    await handle.close();
  }
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("App 私钥不是 RSA");
    const seconds = Math.floor(now / 1000);
    const unsigned = [
      { alg: "RS256", typ: "JWT" },
      { iat: seconds - 60, exp: seconds + 540, iss: String(app.appId) },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
  } finally {
    pem.fill(0);
  }
}

/** Is the repository in the App's installation? If not, where to add it. */
export async function checkAppCoverage(input: {
  readonly dataDir: string;
  readonly app: GithubAppCredentials;
  readonly repo: GithubRepoRef;
  readonly fetch?: typeof fetch;
  /** C-1067: the host GitHub proxy (merge-gate.yaml `github.proxy`). */
  readonly proxy?: string;
  readonly now?: () => number;
}): Promise<AppCoverage> {
  const request =
    input.fetch ?? (input.proxy ? githubProxyFetch(input.proxy) : fetch);
  let jwt: string;
  try {
    jwt = await appJwt(input.dataDir, input.app, (input.now ?? Date.now)());
  } catch {
    throw new GithubBootstrapError(
      "app",
      "读不了 GitHub App 私钥：路径须相对数据目录，文件 0600、目录 0700",
    );
  }
  const get = async (path: string) => {
    let response: Response;
    try {
      response = await request(`https://api.github.com/${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "cardigan-github-bootstrap",
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new GithubBootstrapError("app", "连不上 GitHub API");
    }
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {}
    return { status: response.status, data };
  };
  const { owner, name } = input.repo;
  const app = await get("app");
  const slug = field(app.data, "slug");
  if (
    app.status !== 200 ||
    typeof slug !== "string" ||
    !/^[a-z0-9-]+$/u.test(slug)
  )
    throw new GithubBootstrapError(
      "app",
      `GitHub App 身份校验失败（HTTP ${app.status}）：检查 App 编号和私钥`,
    );
  const repo = await get(`repos/${owner}/${name}/installation`);
  const id = field(repo.data, "id");
  if (repo.status === 200 && Number.isSafeInteger(id))
    return { status: "covered", slug, installationId: id as number };
  if (repo.status !== 404)
    throw new GithubBootstrapError(
      "app",
      `查询 App 安装失败（HTTP ${repo.status}）`,
    );
  // The account may already have the App with a repository selection.
  for (const kind of ["users", "orgs"] as const) {
    const account = await get(`${kind}/${owner}/installation`);
    const installation = field(account.data, "id");
    if (account.status === 200 && Number.isSafeInteger(installation))
      return {
        status: "missing",
        slug,
        installUrl:
          kind === "orgs"
            ? `https://github.com/organizations/${owner}/settings/installations/${installation}`
            : `https://github.com/settings/installations/${installation}`,
      };
  }
  return {
    status: "missing",
    slug,
    installUrl: `https://github.com/apps/${slug}/installations/new`,
  };
}

// ---- The bootstrap ----

export type BootstrapProgress = (
  step: GithubBootstrapStep,
  message: string,
) => void;

export interface GithubBootstrapInput {
  readonly project: string;
  readonly dataDir: string;
  /** Existing repository; absent creates `<owner>/<repoName>` as private. */
  readonly repoUrl?: string;
  /** Name of the repository to create; defaults to the project. */
  readonly repoName?: string;
  readonly baseBranch?: string;
  readonly checks?: CheckStepCommands;
  readonly description?: string;
  readonly app?: GithubAppCredentials;
  readonly run?: ToolRunner;
  readonly fetch?: typeof fetch;
  /** C-1067: the host GitHub proxy, for the App coverage API requests. */
  readonly proxy?: string;
  readonly now?: () => number;
  readonly progress?: BootstrapProgress;
  /** Tests: the ssh program git runs; the arguments stay exactly as in production. */
  readonly sshProgram?: string;
  /** Wait before retrying a just-added deploy key. */
  readonly sleep?: (ms: number) => Promise<void>;
}
export interface GithubBootstrapResult {
  readonly repo: GithubRepoRef;
  readonly created: boolean;
  readonly remote: string;
  readonly htmlUrl: string;
  readonly baseBranch: string;
  readonly keyFile: string;
  readonly knownHostsFile: string;
  readonly workflow: "committed" | "present";
  /** Absent when an existing workflow was kept. */
  readonly checks?: "given" | "blank";
  readonly app: AppCoverage | { readonly status: "skipped" };
  readonly state: GithubBootstrapState;
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u;

export async function bootstrapGithubRepo(
  input: GithubBootstrapInput,
): Promise<GithubBootstrapResult> {
  const run = input.run ?? runTool;
  const now = input.now ?? Date.now;
  const sleep =
    input.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const say = input.progress ?? (() => undefined);
  const dataDir = resolve(input.dataDir);
  const paths = bootstrapPaths(input.project);
  const baseBranch = input.baseBranch ?? "main";
  if (!BRANCH.test(baseBranch) || baseBranch.includes(".."))
    throw new GithubBootstrapError("repo", "基线分支名无效");
  // Validated up front; used only where the repository can run them.
  const given = renderCheckWorkflow(input.checks);
  const blank = renderCheckWorkflow(BLANK_CHECK_COMMANDS);
  const state: GithubBootstrapState = (await readBootstrapState(
    dataDir,
    input.project,
  )) ?? { version: 1, project: input.project, steps: {} };
  const done = async (step: GithubBootstrapStep, message: string) => {
    state.steps[step] = new Date(now()).toISOString();
    await writeBootstrapState(dataDir, state);
    say(step, message);
  };

  // 1. Who the host gh is logged in as.
  const user = await ghApi(run, "account", "GET", "user");
  const login = field(user.data, "login");
  if (user.status !== 200 || typeof login !== "string" || !OWNER.test(login))
    throw new GithubBootstrapError(
      "account",
      `读取 gh 登录账号失败（HTTP ${user.status}）：用所有者账号运行 gh auth login`,
    );
  say("account", `gh 已登录 ${login}`);

  // 2. Repository: attach, or create once.
  let repo: GithubRepoRef;
  let created = false;
  let info: ApiResponse;
  if (input.repoUrl) {
    repo = parseGithubRepoUrl(input.repoUrl);
    info = await ghApi(run, "repo", "GET", `repos/${repo.owner}/${repo.name}`);
    if (info.status === 404)
      throw new GithubBootstrapError(
        "repo",
        `仓库 ${repo.owner}/${repo.name} 不存在，或 gh 登录的 ${login} 看不到它`,
      );
    if (info.status !== 200)
      throw new GithubBootstrapError(
        "repo",
        `读取仓库失败（HTTP ${info.status}）${apiMessage(info.data)}`,
      );
  } else {
    const name = input.repoName ?? input.project;
    if (!validRepoName(name))
      throw new GithubBootstrapError(
        "repo",
        `仓库名 ${name} 不能用在 GitHub 上`,
      );
    repo = { owner: login, name };
    const full = `${login}/${name}`;
    info = await ghApi(run, "repo", "GET", `repos/${full}`);
    if (info.status === 200 && state.created_repo !== full)
      throw new GithubBootstrapError(
        "repo",
        `GitHub 上 ${full} 已经存在，没有改动它。要接入这个仓库请填它的地址；要新建请换一个仓库名`,
      );
    if (info.status === 404) {
      if (state.created_repo === full)
        throw new GithubBootstrapError(
          "repo",
          `之前建的 ${full} 已经不在了（被删除或改名），没有重建；确认后删掉进度文件 ${paths.state} 再重试`,
        );
      const made = await ghApi(run, "repo", "POST", "user/repos", {
        name,
        private: true,
        auto_init: false,
        ...(input.description ? { description: input.description } : {}),
      });
      if (made.status === 422)
        throw new GithubBootstrapError(
          "repo",
          `GitHub 拒绝建仓库 ${full}${apiMessage(made.data)}（可能已存在同名仓库），没有改动任何仓库`,
        );
      if (made.status !== 200 && made.status !== 201)
        throw new GithubBootstrapError(
          "repo",
          `建仓库失败（HTTP ${made.status}）${apiMessage(made.data)}`,
        );
      created = true;
      state.created_repo = full;
      info = made;
    } else if (info.status !== 200)
      throw new GithubBootstrapError(
        "repo",
        `读取仓库失败（HTTP ${info.status}）${apiMessage(info.data)}`,
      );
    else created = true; // ours from an earlier, interrupted run
  }
  const full = `${repo.owner}/${repo.name}`;
  const admin = field(field(info.data, "permissions"), "admin");
  if (admin === false)
    throw new GithubBootstrapError(
      "repo",
      `gh 登录的 ${login} 不是 ${full} 的管理员，加不了部署密钥`,
    );
  const htmlUrl = `https://github.com/${full}`;
  state.repo = full;
  state.base_branch = baseBranch;
  await done(
    "repo",
    created ? `私有仓库 ${full} 已就绪` : `已接入仓库 ${full}`,
  );

  // 3. Writable deploy key, generated on the host; only its public half leaves.
  const keyPath = resolve(dataDir, paths.keyFile);
  await privateDir(dataDir, dirname(keyPath));
  if (!(await exists(keyPath))) {
    const generated = await run(
      "ssh-keygen",
      [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        `cardigan-${input.project}`,
        "-f",
        keyPath,
      ],
      { timeoutMs: 30_000 },
    ).catch(() => undefined);
    if (generated?.code !== 0)
      throw new GithubBootstrapError(
        "deploy_key",
        `生成部署密钥失败：${excerpt(generated?.stderr ?? "") || "没有 ssh-keygen"}`,
      );
  }
  await chmod(keyPath, 0o600);
  await secureCredentialFile(dataDir, paths.keyFile).catch(() => {
    throw new GithubBootstrapError(
      "deploy_key",
      `部署密钥 ${paths.keyFile} 必须是主机独占的 0600 普通文件，目录 0700`,
    );
  });
  const publicKey = (await readFile(`${keyPath}.pub`, "utf8"))
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .join(" ");
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+$/u.test(publicKey))
    throw new GithubBootstrapError("deploy_key", "部署公钥格式不对");
  const keys = await ghApi(run, "deploy_key", "GET", `repos/${full}/keys`);
  if (keys.status !== 200 || !Array.isArray(keys.data))
    throw new GithubBootstrapError(
      "deploy_key",
      `读取部署密钥失败（HTTP ${keys.status}）${apiMessage(keys.data)}`,
    );
  const existing = keys.data.find(
    (k) =>
      typeof field(k, "key") === "string" &&
      (field(k, "key") as string).split(/\s+/u).slice(0, 2).join(" ") ===
        publicKey,
  );
  if (existing && field(existing, "read_only") !== false)
    throw new GithubBootstrapError(
      "deploy_key",
      `${full} 上已有这把部署密钥但是只读：在仓库设置里删掉它后重试`,
    );
  let keyId = field(existing, "id");
  if (!existing) {
    const added = await ghApi(run, "deploy_key", "POST", `repos/${full}/keys`, {
      title: `cardigan-${input.project}`,
      key: publicKey,
      read_only: false,
    });
    keyId = field(added.data, "id");
    if (added.status !== 201 && added.status !== 200)
      throw new GithubBootstrapError(
        "deploy_key",
        `加部署密钥失败（HTTP ${added.status}）${apiMessage(added.data)}`,
      );
  }
  if (Number.isSafeInteger(keyId)) state.deploy_key_id = keyId as number;
  await done(
    "deploy_key",
    existing ? "可写部署密钥已在仓库上" : "可写部署密钥已加到仓库",
  );

  // 4. github.com SSH host keys from the authenticated API, not first use.
  const meta = await ghApi(run, "known_hosts", "GET", "meta");
  const hostKeys = field(meta.data, "ssh_keys");
  if (
    meta.status !== 200 ||
    !Array.isArray(hostKeys) ||
    !hostKeys.length ||
    !hostKeys.every(
      (k) => typeof k === "string" && /^[a-z0-9-]+ [A-Za-z0-9+/=]+$/u.test(k),
    )
  )
    throw new GithubBootstrapError(
      "known_hosts",
      "读不到 GitHub 的 SSH 主机密钥",
    );
  await writePrivate(
    dataDir,
    paths.knownHostsFile,
    `${(hostKeys as string[]).map((k) => `github.com ${k}`).join("\n")}\n`,
  );
  await done("known_hosts", "已记录 github.com 的 SSH 主机密钥");

  // 5. Initial commit or missing workflow, pushed with the deploy key itself.
  const remote = sshRemote(repo);
  const gitEnv = deployKeyGitEnv(dataDir, input.project, input.sshProgram);
  const work = await mkdtemp(join(tmpdir(), "cardigan-github-bootstrap-"));
  const git = async (args: readonly string[], cwd = work) => {
    const result = await run("git", args, {
      cwd,
      env: gitEnv,
      timeoutMs: 300_000,
    });
    if (result.code !== 0)
      throw new GithubBootstrapError(
        "workflow",
        `git ${args[0]} 失败：${excerpt(result.stderr) || `退出码 ${result.code}`}`,
      );
    return result.stdout;
  };
  try {
    // A new key can take a moment to be honoured; retry the first contact.
    let heads: string | undefined;
    for (let attempt = 0; heads === undefined; attempt++) {
      try {
        heads = await git(["ls-remote", "--heads", remote]);
      } catch (error) {
        if (attempt >= 4)
          throw new GithubBootstrapError(
            "workflow",
            `部署密钥连不上仓库：${error instanceof Error ? error.message : ""}`,
          );
        await sleep(3000);
      }
    }
    const identity = [
      "-c",
      "user.name=Cardigan",
      "-c",
      "user.email=cardigan@localhost",
      "-c",
      "commit.gpgsign=false",
    ];
    const branchRef = `refs/heads/${baseBranch}`;
    if (!heads.trim()) {
      // Empty repository: the initial commit creates the base branch.
      await git(["init", "-q", "-b", baseBranch, "."]);
      await mkdir(join(work, ".github", "workflows"), { recursive: true });
      await writeFile(join(work, "README.md"), `# ${repo.name}\n`);
      // Nothing to install or build yet: the first merge check must pass.
      await writeFile(join(work, CHECK_WORKFLOW_PATH), blank);
      await git(["add", "README.md", CHECK_WORKFLOW_PATH]);
      await git([...identity, "commit", "-q", "-m", "chore: initial commit"]);
      await git(["push", "-q", remote, `HEAD:${branchRef}`]);
      state.workflow = "committed";
      state.checks = "blank";
      state.initial_commit = (await git(["rev-parse", "HEAD"])).trim();
      if (field(info.data, "default_branch") !== baseBranch) {
        const patched = await ghApi(run, "workflow", "PATCH", `repos/${full}`, {
          default_branch: baseBranch,
        });
        if (patched.status !== 200)
          throw new GithubBootstrapError(
            "workflow",
            `把默认分支设为 ${baseBranch} 失败（HTTP ${patched.status}）${apiMessage(patched.data)}`,
          );
      }
      await done(
        "workflow",
        `已推送初始提交（README 和检查工作流）到 ${baseBranch}`,
      );
    } else {
      if (!heads.split("\n").some((l) => l.endsWith(`\t${branchRef}`)))
        throw new GithubBootstrapError(
          "workflow",
          `仓库 ${full} 没有基线分支 ${baseBranch}`,
        );
      await git([
        "clone",
        "-q",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        baseBranch,
        remote,
        "repo",
      ]);
      const clone = join(work, "repo");
      if (await exists(join(clone, CHECK_WORKFLOW_PATH))) {
        // Never overwritten; still prove the key may push.
        await git(
          ["push", "--dry-run", "-q", "origin", `HEAD:${branchRef}`],
          clone,
        );
        state.workflow = "present";
        await done(
          "workflow",
          `${CHECK_WORKFLOW_PATH} 已存在，未覆盖；部署密钥可推送`,
        );
      } else {
        await mkdir(join(clone, ".github", "workflows"), { recursive: true });
        // Node commands only where a pnpm project is checked in.
        const pnpm =
          input.checks !== undefined &&
          (await exists(join(clone, "package.json"))) &&
          (await exists(join(clone, "pnpm-lock.yaml")));
        await writeFile(join(clone, CHECK_WORKFLOW_PATH), pnpm ? given : blank);
        await git(["add", CHECK_WORKFLOW_PATH], clone);
        await git(
          [
            ...identity,
            "commit",
            "-q",
            "-m",
            "ci: add Cardigan check workflow",
          ],
          clone,
        );
        await git(["push", "-q", "origin", `HEAD:${branchRef}`], clone);
        state.workflow = "committed";
        state.checks = pnpm ? "given" : "blank";
        await done("workflow", `已把检查工作流提交到 ${baseBranch}`);
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  // 6. App coverage.
  let app: GithubBootstrapResult["app"] = { status: "skipped" };
  if (input.app) {
    app = await checkAppCoverage({
      dataDir,
      app: input.app,
      repo,
      ...(input.fetch ? { fetch: input.fetch } : {}),
      ...(input.proxy ? { proxy: input.proxy } : {}),
      now,
    });
    state.app = {
      app_id: input.app.appId,
      private_key_file: input.app.privateKeyFile,
      slug: app.slug,
      status: app.status,
      checked_at: new Date(now()).toISOString(),
      ...(app.status === "covered"
        ? { installation_id: app.installationId }
        : { install_url: app.installUrl }),
    };
    await done(
      "app",
      app.status === "covered"
        ? `GitHub App ${app.slug} 已覆盖仓库（安装 ${app.installationId}）`
        : `GitHub App ${app.slug} 还没覆盖仓库，安装链接：${app.installUrl}`,
    );
  } else say("app", "未指定 GitHub App，跳过覆盖检查");

  return {
    repo,
    created,
    remote: sshRemote(repo),
    htmlUrl,
    baseBranch,
    keyFile: paths.keyFile,
    knownHostsFile: paths.knownHostsFile,
    workflow: state.workflow ?? "present",
    ...(state.checks ? { checks: state.checks } : {}),
    app,
    state,
  };
}

/**
 * C-1046: take a deleted project's deploy key off its repository, found by
 * the id the bootstrap recorded or else by the public half on disk. The
 * repository itself stays: the host `gh` has no delete_repo scope, and
 * deleting it is the owner's call.
 */
export async function revokeDeployKey(input: {
  readonly project: string;
  readonly dataDir: string;
  /** `owner/name`; defaults to the repository the bootstrap recorded. */
  readonly repo?: string;
  readonly run?: ToolRunner;
}): Promise<
  | { readonly status: "revoked"; readonly repo: string; readonly id: number }
  | { readonly status: "absent"; readonly repo?: string }
> {
  const run = input.run ?? runTool;
  const dataDir = resolve(input.dataDir);
  const state = await readBootstrapState(dataDir, input.project);
  const full = input.repo ?? state?.repo;
  if (full === undefined) return { status: "absent" };
  const [owner, name] = full.split("/");
  if (!owner || !name || !OWNER.test(owner) || !validRepoName(name))
    throw new GithubBootstrapError("deploy_key", "仓库须写成 owner/repo");
  const remove = (id: number) =>
    ghApi(run, "deploy_key", "DELETE", `repos/${full}/keys/${id}`);
  // The recorded key first: the list below is only its first page.
  if (state?.deploy_key_id !== undefined) {
    const removed = await remove(state.deploy_key_id);
    if (removed.status === 200 || removed.status === 204)
      return { status: "revoked", repo: full, id: state.deploy_key_id };
    if (removed.status !== 404)
      throw new GithubBootstrapError(
        "deploy_key",
        `撤掉部署密钥失败（HTTP ${removed.status}）${apiMessage(removed.data)}`,
      );
  }
  const publicKey = await readFile(
    `${resolve(dataDir, bootstrapPaths(input.project).keyFile)}.pub`,
    "utf8",
  )
    .then((text) => text.trim().split(/\s+/u).slice(0, 2).join(" "))
    .catch(() => undefined);
  const keys = await ghApi(run, "deploy_key", "GET", `repos/${full}/keys`);
  if (keys.status === 404) return { status: "absent", repo: full };
  if (keys.status !== 200 || !Array.isArray(keys.data))
    throw new GithubBootstrapError(
      "deploy_key",
      `读取部署密钥失败（HTTP ${keys.status}）${apiMessage(keys.data)}`,
    );
  const found = keys.data.find(
    (k) =>
      publicKey !== undefined &&
      typeof field(k, "key") === "string" &&
      (field(k, "key") as string).split(/\s+/u).slice(0, 2).join(" ") ===
        publicKey,
  );
  const id = field(found, "id");
  if (!Number.isSafeInteger(id)) return { status: "absent", repo: full };
  const removed = await remove(id as number);
  if (removed.status === 404) return { status: "absent", repo: full };
  if (removed.status !== 200 && removed.status !== 204)
    throw new GithubBootstrapError(
      "deploy_key",
      `撤掉部署密钥失败（HTTP ${removed.status}）${apiMessage(removed.data)}`,
    );
  return { status: "revoked", repo: full, id: id as number };
}

/**
 * `ssh` through the project's deploy key and pinned github.com host keys only:
 * no agent, no user config, no first-use trust.
 */
export function deployKeySshCommand(
  dataDir: string,
  project: string,
  sshProgram = "ssh",
): string {
  const paths = bootstrapPaths(project);
  return [
    `'${sshProgram}'`,
    "-F /dev/null",
    `-i '${resolve(dataDir, paths.keyFile)}'`,
    "-o IdentitiesOnly=yes",
    "-o IdentityAgent=none",
    "-o BatchMode=yes",
    "-o StrictHostKeyChecking=yes",
    `-o UserKnownHostsFile='${resolve(dataDir, paths.knownHostsFile)}'`,
  ].join(" ");
}
function deployKeyGitEnv(
  dataDir: string,
  project: string,
  sshProgram?: string,
): Readonly<Record<string, string>> {
  return {
    GIT_SSH_COMMAND: deployKeySshCommand(dataDir, project, sshProgram),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

export class GithubCloneError extends Error {
  constructor(message: string) {
    super(redactBootstrapText(message));
    this.name = "GithubCloneError";
  }
}

/**
 * C-1042: the host checkout of a bootstrapped repository, cloned with the
 * project's deploy key; the clone keeps using that key for later fetches. A
 * directory that is already a clone of the same remote is kept as it is;
 * anything else there is never touched.
 */
export async function cloneBootstrappedRepo(input: {
  readonly dataDir: string;
  readonly project: string;
  readonly remote: string;
  /** Absolute target directory. */
  readonly path: string;
  readonly baseBranch: string;
  readonly run?: ToolRunner;
  readonly sshProgram?: string;
}): Promise<"cloned" | "present"> {
  const run = input.run ?? runTool;
  const dataDir = resolve(input.dataDir);
  if (!BRANCH.test(input.baseBranch) || input.baseBranch.includes(".."))
    throw new GithubCloneError("基线分支名无效");
  const env = deployKeyGitEnv(dataDir, input.project, input.sshProgram);
  const git = async (args: readonly string[], cwd?: string) => {
    const result = await run("git", args, {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      timeoutMs: 600_000,
    });
    return result;
  };
  if (await exists(input.path)) {
    const origin = await git(
      ["-C", input.path, "config", "--get", "remote.origin.url"],
      input.path,
    );
    if (origin.code !== 0 || origin.stdout.trim() !== input.remote)
      throw new GithubCloneError(
        `${input.path} 已存在，但不是 ${input.remote} 的克隆，没有改动它；换一个目录或移走它再重试`,
      );
    const branch = await git(
      [
        "-C",
        input.path,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${input.baseBranch}`,
      ],
      input.path,
    );
    if (branch.code !== 0)
      throw new GithubCloneError(
        `${input.path} 没有基线分支 ${input.baseBranch}`,
      );
    return "present";
  }
  await mkdir(dirname(input.path), { recursive: true });
  const cloned = await git([
    "clone",
    "-q",
    "--branch",
    input.baseBranch,
    "--",
    input.remote,
    input.path,
  ]);
  if (cloned.code !== 0)
    throw new GithubCloneError(
      `git clone 失败：${excerpt(cloned.stderr) || `退出码 ${cloned.code}`}`,
    );
  const configured = await git(
    [
      "-C",
      input.path,
      "config",
      "core.sshCommand",
      deployKeySshCommand(dataDir, input.project, input.sshProgram),
    ],
    input.path,
  );
  if (configured.code !== 0)
    throw new GithubCloneError(
      `设置克隆的部署密钥失败：${excerpt(configured.stderr)}`,
    );
  return "cloned";
}

/** Recheck an App the bootstrap is waiting on and record the outcome. */
export async function recheckBootstrapApp(input: {
  readonly dataDir: string;
  readonly project: string;
  readonly fetch?: typeof fetch;
  /** C-1067: the host GitHub proxy (merge-gate.yaml `github.proxy`). */
  readonly proxy?: string;
  readonly now?: () => number;
}): Promise<
  | { readonly state: GithubBootstrapState; readonly coverage: AppCoverage }
  | undefined
> {
  const state = await readBootstrapState(input.dataDir, input.project);
  if (state?.app?.status !== "missing" || !state.repo) return undefined;
  const [owner, name] = state.repo.split("/") as [string, string];
  const now = input.now ?? Date.now;
  const coverage = await checkAppCoverage({
    dataDir: input.dataDir,
    app: {
      appId: state.app.app_id,
      privateKeyFile: state.app.private_key_file,
    },
    repo: { owner, name },
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.proxy ? { proxy: input.proxy } : {}),
    now,
  });
  state.app = {
    app_id: state.app.app_id,
    private_key_file: state.app.private_key_file,
    slug: coverage.slug,
    status: coverage.status,
    checked_at: new Date(now()).toISOString(),
    ...(coverage.status === "covered"
      ? { installation_id: coverage.installationId }
      : { install_url: coverage.installUrl }),
  };
  if (coverage.status === "covered")
    state.steps.app = new Date(now()).toISOString();
  await writeBootstrapState(input.dataDir, state);
  return { state, coverage };
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
