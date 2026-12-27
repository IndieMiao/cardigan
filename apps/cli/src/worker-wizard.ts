import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Machine } from "@cardigan/domain";
import {
  appendWorkerBinding,
  MachineCheckJournal,
  matchesWorkerPlatform,
  missingHarnessGuidance,
  onboardWorker,
  type PairedIdQuery,
  pairedMachine,
  pairedSetupCommand,
  parseWorkerOnboarding,
  queryPairedIds,
  RuntimeTargets,
  readOnboardingYaml,
  readWorkerPrivateFile,
  refreshWorkerObservations,
  reservePairedDraft,
  runtimeTargetBinding,
  runtimeWorkersPath,
  WORKER_STEPS,
  type WorkerOnboardingConfig,
  WorkerOnboardingError,
  type WorkerProbeRunner,
  workerCheckConfig,
  workerJournalId,
  workerOnboardingStatus,
  writePairedSetupScript,
} from "@cardigan/host";
import { openStore } from "@cardigan/store";
import { loadOptionalConfigSync } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import { missingWorkerHarnesses } from "./harness-check.js";
import { hasToken, resolveDataDir } from "./host.js";
import type { CliIo } from "./io.js";
import { cliLaunchPaths } from "./paths.js";
import { terminalExecution } from "./runtime-check.js";
import { runWorkflowCommand } from "./workflow.js";

const USAGE = `用法：cardigan worker add|resume|check|status|apply-config --project <项目> --machine <机器>
  add|resume|check [--host <SSH 主机>] [--config <私有 YAML>] [--dry-run]
  add [--admin <设备管理员账号>] [--wait <分钟>]：机器已服务其它项目时，按同机配置生成接入配置和一行设备命令，等待检查通过后追加到 runtime-workers.yaml。
  resume [--confirm-config <配置摘要>]：确认新配置，留存旧记录并重新检查。
  通用：[--data-dir <目录>]；配置目录由 CARDIGAN_CONFIG_DIR 指定。
  默认配置：worker-<机器>-<项目>.yaml；详见 docs/linux-worker.md、docs/macos-worker.md。
  dry-run 只显示步骤，不读配置、不建子进程、不写文件、不联网。`;

/** C-1059: device steps the paired setup line takes care of. */
const SETUP_STEPS = new Set(["ssh", "account", "directories", "helpers"]);
const POLL_MS = 15_000;

export interface WorkerCommandDeps {
  readonly queryIds?: PairedIdQuery;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export async function runWorkerCommand(
  argv: readonly string[],
  io: CliIo,
  probe?: WorkerProbeRunner,
  deps: WorkerCommandDeps = {},
): Promise<number> {
  if (hasToken(io) || io.env.MCP_TOKEN !== undefined)
    throw new CliError(
      "worker 命令仅限人类操作，Token 模式不可用。",
      EXIT.usage,
    );
  if (argv.includes("--help")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  const [mode, ...args] = argv;
  if (
    mode !== "add" &&
    mode !== "resume" &&
    mode !== "check" &&
    mode !== "apply-config" &&
    mode !== "status"
  )
    throw new CliError(USAGE, EXIT.usage);
  const flags: Record<string, string> = {};
  let dry = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--dry-run" && !dry) {
      dry = true;
      continue;
    }
    const match =
      /^--(project|machine|host|config|data-dir|confirm-config|admin|wait)(?:=(.*))?$/u.exec(
        arg,
      );
    const name = match?.[1],
      value = match?.[2] ?? args[++i];
    if (!name || !value || value.startsWith("--") || flags[name] !== undefined)
      throw new CliError("worker 参数无效。", EXIT.usage);
    flags[name] = value;
  }
  const project = flags.project,
    machine = flags.machine;
  if (!project || !machine) throw new CliError(USAGE, EXIT.usage);
  if (
    flags["confirm-config"] !== undefined &&
    (mode !== "resume" || !/^[a-f0-9]{64}$/u.test(flags["confirm-config"]))
  )
    throw new CliError(
      "--confirm-config 仅用于 resume，需填写完整配置摘要。",
      EXIT.usage,
    );
  if (mode === "apply-config" && (machine === "local" || flags.host))
    throw new CliError(USAGE, EXIT.usage);
  if (
    (mode !== "add" &&
      (flags.admin !== undefined || flags.wait !== undefined)) ||
    (flags.wait !== undefined && !/^(?:0|[1-9][0-9]{0,2})$/u.test(flags.wait))
  )
    throw new CliError(USAGE, EXIT.usage);
  const waitMs = Number(flags.wait ?? 30) * 60_000;
  const sleep = deps.sleep ?? delay;
  const now = deps.now ?? Date.now;
  let digest: string | undefined;
  try {
    workerJournalId(project, machine);
    if (dry) {
      if (mode === "apply-config") {
        io.stdout("dry-run: 等待旧绑定排空 → 检查 worker → 检查机器");
        return EXIT.ok;
      }
      io.stdout(
        `dry-run: ${WORKER_STEPS.join(" → ")}\n需要私有配置：SSH 固定主机密钥、项目账号/目录、hc/helper、HTTPS MCP。`,
      );
      return EXIT.ok;
    }
    const configRoot = dirname(runtimeWorkersPath(io.env));
    if (mode === "status") {
      const journal = workerOnboardingStatus(configRoot, project, machine);
      io.stdout(
        journal
          ? JSON.stringify({
              recorded_at: journal.updated_at,
              steps: journal.steps,
            })
          : "没有接入记录",
      );
      return EXIT.ok;
    }
    if (io.platform !== "linux")
      throw new WorkerOnboardingError("worker_controller_linux_required");
    const dataDir = resolveDataDir(io, flags["data-dir"]);
    const store = openStore({ dataDir });
    try {
      let pinned: string | undefined;
      let checkCurrent: (() => void) | undefined;
      if (mode === "apply-config") {
        const connection = await terminalExecution(io, dataDir, null, machine);
        const created = await RuntimeTargets.create({
          ...connection,
          env: io.env,
          store,
          project,
        });
        if (!created.ok)
          throw new CliError("无法读取 worker 绑定", EXIT.failure);
        const state = () => created.value.bindingState(project, machine);
        const pin = state().fingerprint;
        if (state().pending) io.stdout("等待本项目在该机器上的旧绑定排空");
        const current = () => {
          const next = state();
          if (next.fingerprint !== pin)
            throw new CliError("绑定已再次变更，请重新检查", EXIT.failure);
          return next;
        };
        while (current().pending) await delay(1000);
        pinned = pin;
        checkCurrent = () => {
          if (current().pending)
            throw new CliError("绑定仍在排空", EXIT.failure);
        };
      }
      const draftFile =
        flags.config ?? join(configRoot, `worker-${machine}-${project}.yaml`);
      // C-1059: a machine that already serves other projects gets its draft,
      // setup line and runtime-workers.yaml entry from the command itself.
      const paired =
        mode === "add"
          ? pairedMachine(configRoot, dataDir, project, machine)
          : undefined;
      if (
        paired &&
        !flags.config &&
        readWorkerPrivateFile(draftFile) === undefined
      ) {
        const sibling = paired.siblings[0];
        if (!sibling)
          throw new WorkerOnboardingError("worker_machine_unpaired");
        const device = await (deps.queryIds ?? queryPairedIds)(
          sibling,
          paired.siblings.map((w) => w.execution.user ?? ""),
        );
        const derived = await reservePairedDraft({
          configRoot,
          dataDir,
          project,
          machine,
          device,
        });
        const tunnel = derived.config.worker.execution.mcp?.tunnel
          ? `，回连隧道端口 ${new URL(derived.config.mcp_url).port}`
          : "";
        io.stdout(
          `已照同机项目 ${sibling.project_id} 生成接入配置 worker-${machine}-${project}.yaml：账号 ${derived.config.worker.execution.user}，UID/GID ${derived.config.uid}${tunnel}。`,
        );
      }
      const journal = new MachineCheckJournal(store);
      // Each attempt is its own check job, so sibling projects' checks of
      // this machine never wait behind the operator.
      const attempt = async (report: (line: string) => void) => {
        const { job, joined } = journal.claim(
          project,
          machine,
          "worker",
          "cli",
        );
        if (joined) throw new WorkerOnboardingError("worker_busy");
        let failed = "configuration";
        let blocked: string | undefined;
        let checked: WorkerOnboardingConfig | undefined;
        const passed = await journal.execute(
          job,
          async (progress) => {
            progress("configuration");
            const draft = parseWorkerOnboarding(
              readOnboardingYaml(draftFile),
              dataDir,
            );
            const workerCheck =
              mode === "apply-config" || mode === "check"
                ? workerCheckConfig(draft, configRoot, dataDir, mode)
                : { config: draft };
            const { config } = workerCheck;
            if (
              pinned &&
              runtimeTargetBinding(config.worker).fingerprint !== pinned
            )
              throw new CliError("绑定已再次变更，请重新检查", EXIT.failure);
            checkCurrent?.();
            digest = config.digest;
            checked = config;
            if (
              config.worker.project_id !== project ||
              config.worker.machine_id !== machine ||
              (flags.host !== undefined &&
                flags.host !== config.worker.execution.host)
            )
              throw new WorkerOnboardingError("worker_identity_conflict");
            const matchesCheckedWorker = (registered: Machine) =>
              registered.herdr_machine === machine &&
              matchesWorkerPlatform(registered, config.worker);
            const registration = async (create: boolean) => {
              if (!store.getProject(project)) return false;
              const machines = store.uow.read((tx) =>
                store.listProjects().flatMap((p) => {
                  const m = tx.machines.get(p.id, machine);
                  return m ? [{ project: p.id, machine: m }] : [];
                }),
              );
              if (machines.some((m) => !matchesCheckedWorker(m.machine)))
                return false;
              // Preserve online/draining and all existing capacity/tags.
              if (machines.some((m) => m.project === project)) return true;
              if (!create) return false;
              const silent = { ...io, stdout: () => {}, stderr: () => {} };
              return (
                (await runWorkflowCommand(
                  [
                    "machine",
                    "register",
                    machine,
                    "--project",
                    project,
                    "--data-dir",
                    dataDir,
                    "--label",
                    machines[0]?.machine.label ?? machine,
                    "--os",
                    config.worker.os,
                    "--arch",
                    config.worker.arch,
                    "--status",
                    "offline",
                  ],
                  silent,
                )) === EXIT.ok
              );
            };

            const passed = await onboardWorker({
              ...workerCheck,
              configRoot,
              dataDir,
              mode: mode === "apply-config" ? "check" : mode,
              ...(flags["confirm-config"]
                ? { confirmConfig: flags["confirm-config"] }
                : {}),
              registration,
              ...(probe ? { probe } : {}),
              beforeStep: progress,
              report: (step, state, reason, next) => {
                if (state === "blocked") {
                  failed = step;
                  blocked = step;
                }
                const setup =
                  paired &&
                  (SETUP_STEPS.has(step) ||
                    (step === "resources" && config.worker.os === "linux"));
                report(
                  `${step}: ${state} (${reason})${
                    setup && state === "blocked"
                      ? "\n在控制主机执行上面那一行设备命令（可以重复执行）。"
                      : next
                        ? `\n${next}`
                        : ""
                  }`,
                );
              },
            });
            checkCurrent?.();
            if (passed) progress("capabilities");
            await refreshWorkerObservations(
              store,
              config.worker,
              passed,
              io.env,
              {
                ...(mode === "check" || mode === "apply-config"
                  ? { fullWorkerCheckId: job.id }
                  : {}),
                browsersPath: () =>
                  loadOptionalConfigSync(cliLaunchPaths(io, dataDir))?.browser
                    ?.browsers_path,
              },
            );
            // C-1061: a harness the project's launch profiles need but this
            // account cannot run fails the check here, not at dispatch.
            if (passed) {
              progress("harnesses");
              const missing = missingWorkerHarnesses(
                io,
                store,
                dataDir,
                project,
                machine,
                report,
              );
              if (missing.length) {
                failed = "harnesses";
                blocked = "harnesses";
                report(
                  `harnesses: blocked (worker_harness_missing)\n${missingHarnessGuidance(
                    missing,
                    {
                      user: config.worker.execution.user,
                      path: config.worker.execution.path,
                      recheck: `cardigan worker ${mode} --project ${project} --machine ${machine}`,
                    },
                  )}`,
                );
                return false;
              }
            }
            return passed;
          },
          (ok) => ({
            status: ok ? "passed" : "failed",
            failed_steps: ok ? [] : [failed],
          }),
        );
        return { passed, blocked, config: checked };
      };

      // Repeated rounds print each line once.
      const seen = new Set<string>();
      const quiet = (line: string) => {
        if (seen.has(line)) return;
        seen.add(line);
        io.stdout(line);
      };
      let result = await attempt(quiet);
      if (
        paired &&
        !result.passed &&
        result.config &&
        result.blocked &&
        !["registration", "draft"].includes(result.blocked)
      ) {
        const config = result.config;
        const { file } = writePairedSetupScript(
          config,
          paired.siblings.map((w) => w.execution.user ?? ""),
        );
        io.stdout(
          `设备命令（在控制主机执行；需要设备上能 sudo 的账号${flags.admin ? "" : "，把 <管理员> 换成它"}）：\n${pairedSetupCommand(config, file, flags.admin)}`,
        );
        const deadline = now() + waitMs;
        if (waitMs > 0)
          io.stdout(
            `每 15 秒复查一次，最多等 ${waitMs / 60_000} 分钟；中途退出后重跑同一条 worker add 即可继续。`,
          );
        while (!result.passed && now() < deadline) {
          await sleep(POLL_MS);
          try {
            result = await attempt(quiet);
          } catch (error) {
            // A patrol of this machine is running; ask again next round.
            if (
              !(error instanceof WorkerOnboardingError) ||
              error.code !== "worker_busy"
            )
              throw error;
          }
        }
      }
      const passed = result.passed;
      if (passed && paired && result.config) {
        const appended = await appendWorkerBinding(
          configRoot,
          dataDir,
          result.config,
        );
        io.stdout(
          appended === "appended"
            ? "已追加到 runtime-workers.yaml（未开启远程派发，其它条目未改动）。"
            : "runtime-workers.yaml 已有同样的条目，未改动。",
        );
        return await runWorkflowCommand(
          [
            "machine",
            "check",
            machine,
            "--project",
            project,
            "--data-dir",
            dataDir,
          ],
          io,
        );
      }
      if (passed && mode === "apply-config") {
        checkCurrent?.();
        const status = await runWorkflowCommand(
          [
            "machine",
            "check",
            machine,
            "--project",
            project,
            "--data-dir",
            dataDir,
          ],
          io,
        );
        checkCurrent?.();
        return status;
      }
      if (passed)
        io.stdout(
          "接入检查通过；未启用远程派发。MCP 已验证 HTTPS 可达和未鉴权拒绝，启动鉴权由运行目标检查负责。",
        );
      return passed ? EXIT.ok : EXIT.failure;
    } finally {
      store.close();
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      error instanceof WorkerOnboardingError
        ? error.code
        : "worker_operation_failed",
      EXIT.failure,
      [
        error instanceof WorkerOnboardingError &&
        [
          "worker_config_changed",
          "worker_config_confirmation_invalid",
        ].includes(error.code) &&
        digest
          ? `核对私有配置与现有运行目标；确认后执行 cardigan worker resume --project ${project} --machine ${machine}${[
              "config",
              "data-dir",
            ]
              .filter((name) => flags[name])
              .map(
                (name) =>
                  ` --${name} '${flags[name]?.replaceAll("'", "'\\''")}'`,
              )
              .join(
                "",
              )} --confirm-config ${digest}。旧记录留档，所有步骤重新检查；运行配置不自动改写。`
          : error instanceof WorkerOnboardingError &&
              error.code === "worker_session_taken"
            ? `同机已有绑定或草案使用会话名 ${project}-${machine}（或其短名），未生成接入配置。核对 runtime-workers.yaml 里这台机器各项目的 session，两个项目不能共用一个会话名；已有绑定不自动改名。`
            : "参见 docs/linux-worker.md 或 docs/macos-worker.md；核对私有配置和权限后重试。",
      ],
    );
  }
}
