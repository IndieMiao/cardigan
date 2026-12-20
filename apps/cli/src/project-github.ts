import { relative, resolve } from "node:path";
import type { ProjectId } from "@cardigan/domain";
import {
  bootstrapGithubRepo,
  CHECK_WORKFLOW_PATH,
  type GithubAppCredentials,
  GithubBootstrapError,
  type GithubBootstrapInput,
  type GithubBootstrapResult,
  loadMergeGateConfig,
  readBootstrapState,
  recheckBootstrapApp,
  recordGithubAppCoverage,
} from "@cardigan/host";
import { Store } from "@cardigan/store";
import { CliError, EXIT } from "./errors.js";
import { announceDataDir, githubProxyOption, resolveProject } from "./host.js";
import type { CliIo } from "./io.js";

const USAGE = [
  "用法：cardigan project github-bootstrap [--repo <仓库地址>] [--name <仓库名>] [--base-branch main]",
  "         [--app-executor <合并闸门执行器> | --app-id <编号> --app-key-file <相对数据目录>]",
  "         [--wait] [--project <p>] [--data-dir <目录>]",
  "",
  "不带 --repo 时在 gh 登录的账号下建同名私有仓库（--name 改名）；带 --repo 时接入已有仓库。",
  "两种情况都会加可写部署密钥、推送初始提交或缺少的检查工作流，并检查 GitHub App 是否覆盖仓库。",
  "App 没覆盖时在 Needs You 放一条带安装链接的待办，server 每分钟复检，装好后自动结项；",
  "--wait 让本命令也等到装好为止。",
].join("\n");

const FLAGS = [
  "repo",
  "name",
  "base-branch",
  "app-executor",
  "app-id",
  "app-key-file",
  "project",
  "data-dir",
] as const;
const MARK = { ok: "✓", wait: "…", fail: "✗" } as const;

export interface ProjectGithubDeps {
  readonly bootstrap?: (
    input: GithubBootstrapInput,
  ) => Promise<GithubBootstrapResult>;
  readonly recheck?: typeof recheckBootstrapApp;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitIntervalMs?: number;
  readonly waitLimitMs?: number;
  readonly now?: () => Date;
}

export async function runProjectGithubBootstrap(
  args: readonly string[],
  io: CliIo,
  deps: ProjectGithubDeps = {},
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  const flags: Partial<Record<(typeof FLAGS)[number], string>> = {};
  let wait = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--wait" && !wait) {
      wait = true;
      continue;
    }
    const name = arg.startsWith("--") ? arg.slice(2) : undefined;
    const value = args[i + 1];
    if (
      name === undefined ||
      !(FLAGS as readonly string[]).includes(name) ||
      flags[name as (typeof FLAGS)[number]] !== undefined ||
      value === undefined ||
      value.startsWith("--")
    )
      throw new CliError(`不认识的参数：${arg}`, EXIT.usage, [USAGE]);
    flags[name as (typeof FLAGS)[number]] = value;
    i++;
  }
  if (flags.repo !== undefined && flags.name !== undefined)
    throw new CliError("--repo 和 --name 只能给一个", EXIT.usage, [USAGE]);
  if (
    flags["app-executor"] !== undefined &&
    (flags["app-id"] !== undefined || flags["app-key-file"] !== undefined)
  )
    throw new CliError(
      "--app-executor 和 --app-id/--app-key-file 只能用一种",
      EXIT.usage,
      [USAGE],
    );
  if ((flags["app-id"] === undefined) !== (flags["app-key-file"] === undefined))
    throw new CliError("--app-id 和 --app-key-file 要一起给", EXIT.usage, [
      USAGE,
    ]);

  const dataDir = announceDataDir(io, flags["data-dir"]);
  const store = Store.open({ dataDir });
  try {
    const project = resolveProject(store, io, flags.project);
    const app = await appCredentials(store, io, dataDir, flags);
    const now = deps.now ?? (() => new Date());
    const clock = { now: () => now().toISOString() };
    let result: GithubBootstrapResult;
    try {
      result = await (deps.bootstrap ?? bootstrapGithubRepo)({
        project,
        dataDir,
        ...(flags.repo === undefined ? {} : { repoUrl: flags.repo }),
        ...(flags.name === undefined ? {} : { repoName: flags.name }),
        ...(flags["base-branch"] === undefined
          ? {}
          : { baseBranch: flags["base-branch"] }),
        ...(app ? { app } : {}),
        ...(await githubProxyOption(store, io, dataDir)),
        progress: (step, message) =>
          io.stdout(`${MARK.ok} ${step}：${message}`),
      });
    } catch (error) {
      if (error instanceof GithubBootstrapError) {
        io.stderr(`${MARK.fail} ${error.step}：${error.message}`);
        io.stderr("修好后重跑同一条命令，从这一步接着做。");
        return EXIT.failure;
      }
      throw error;
    }

    io.stdout(
      [
        "",
        `仓库：${result.htmlUrl}（基线 ${result.baseBranch}）`,
        "合并闸门 push 段：",
        `  remote: ${result.remote}`,
        `  key_file: ${result.keyFile}`,
        `  known_hosts_file: ${result.knownHostsFile}`,
      ].join("\n"),
    );
    if (result.checks === "blank")
      io.stdout(
        `检查工作流的六步命令都是 true：代码搭起来后按实际技术栈改 ${CHECK_WORKFLOW_PATH}，并同步执行器的 step_contract。`,
      );
    if (result.app.status === "skipped") {
      io.stdout(
        "没有指定 GitHub App（--app-executor 或 --app-id），跳过 App 覆盖检查。",
      );
      return EXIT.ok;
    }
    const repo = `${result.repo.owner}/${result.repo.name}`;
    if (result.app.status === "covered") {
      recordGithubAppCoverage(
        store,
        project,
        {
          repo,
          app: result.app.slug,
          install_url: `https://github.com/apps/${result.app.slug}/installations/new`,
          covered: true,
        },
        clock,
      );
      io.stdout(`执行器：installation_id: ${result.app.installationId}`);
      return EXIT.ok;
    }
    recordGithubAppCoverage(
      store,
      project,
      {
        repo,
        app: result.app.slug,
        install_url: result.app.installUrl,
        covered: false,
      },
      clock,
    );
    io.stdout(
      `${MARK.wait} GitHub App ${result.app.slug} 还没覆盖 ${repo}，已在 Needs You 放安装链接：${result.app.installUrl}`,
    );
    if (!wait) {
      io.stdout("装好后 server 每分钟复检，自动结项并记下安装编号。");
      return EXIT.ok;
    }
    return await waitForApp(store, io, dataDir, project, repo, clock, deps);
  } finally {
    store.close();
  }
}

export async function waitForApp(
  store: Store,
  io: CliIo,
  dataDir: string,
  project: ProjectId,
  repo: string,
  clock: { now: () => string },
  deps: ProjectGithubDeps,
): Promise<number> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const interval = deps.waitIntervalMs ?? 15_000;
  const limit = deps.waitLimitMs ?? 60 * 60_000;
  for (let waited = 0; waited < limit; waited += interval) {
    await sleep(interval);
    const result = await (deps.recheck ?? recheckBootstrapApp)({
      dataDir,
      project,
      ...(await githubProxyOption(store, io, dataDir)),
    });
    // Recorded by the server patrol in the meantime.
    if (!result) break;
    const { coverage } = result;
    recordGithubAppCoverage(
      store,
      project,
      {
        repo,
        app: coverage.slug,
        install_url:
          coverage.status === "missing"
            ? coverage.installUrl
            : `https://github.com/apps/${coverage.slug}/installations/new`,
        covered: coverage.status === "covered",
      },
      clock,
    );
    if (coverage.status === "covered") {
      io.stdout(
        `${MARK.ok} app：GitHub App 已覆盖仓库，执行器 installation_id: ${coverage.installationId}`,
      );
      return EXIT.ok;
    }
  }
  const state = await readBootstrapState(dataDir, project);
  if (state?.app?.status === "covered") {
    io.stdout(
      `${MARK.ok} app：GitHub App 已覆盖仓库，执行器 installation_id: ${state.app.installation_id}`,
    );
    return EXIT.ok;
  }
  io.stderr(
    "等了一小时 App 仍未覆盖仓库；待办还在 Needs You，装好后系统会自动结项。",
  );
  return EXIT.failure;
}

async function appCredentials(
  store: Store,
  io: CliIo,
  dataDir: string,
  flags: Partial<Record<(typeof FLAGS)[number], string>>,
): Promise<GithubAppCredentials | undefined> {
  if (flags["app-id"] !== undefined) {
    const appId = Number(flags["app-id"]);
    if (!Number.isSafeInteger(appId) || appId < 1)
      throw new CliError("--app-id 必须是正整数", EXIT.usage);
    return { appId, privateKeyFile: flags["app-key-file"] as string };
  }
  const name = flags["app-executor"];
  if (name === undefined) return undefined;
  const projects = store.listProjects();
  const config = await loadMergeGateConfig({
    dataDir,
    baseBranches: Object.fromEntries(
      projects.map((p) => [p.id, p.base_branch ?? "main"]),
    ),
    projectIds: projects.map((p) => p.id),
    env: io.env,
  });
  const executor = config.forExecutor?.(name);
  if (executor?.type !== "github")
    throw new CliError(
      `merge-gate.yaml 里没有可用的 GitHub 执行器 ${name}`,
      EXIT.usage,
    );
  return {
    appId: executor.appId,
    privateKeyFile: relative(resolve(dataDir), executor.privateKeyFile),
  };
}
