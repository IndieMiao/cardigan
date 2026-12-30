import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { LaunchConfigError } from "@cardigan/roles";
import { runAdminCommand } from "./admin.js";
import { runAssignmentCommand } from "./assignment.js";
import { runAvatarCommand } from "./avatar.js";
import { runCapabilityCommand } from "./capability.js";
import { tokenFileOption } from "./command-access.js";
import { runContentCommand } from "./content.js";
import { runCpuProfileCommand } from "./cpu-profile.js";
import { runDecisionCommand } from "./decision.js";
import { runDeployCommand } from "./deploy.js";
import { runEmployeeCommand } from "./employee.js";
import { CliError, EXIT } from "./errors.js";
import { runExtMessageCommand } from "./ext-message.js";
import { authorizeCliInvocation, openCliStore } from "./host.js";
import { runCapacityCommand, runConfigCommand } from "./host-config.js";
import { attentionCommand, inboxCommand } from "./inbox.js";
import type { CliIo } from "./io.js";
import { runLaunchCommand } from "./launch.js";
import { runHcCommand, runMaintenanceCommand } from "./maintenance.js";
import { runMemberCommand } from "./member.js";
import { runMergeCommand } from "./merge.js";
import { runPreferenceCommand } from "./preference.js";
import { runProjectTemplateCommand } from "./project-template.js";
import { resolveQualifiedArgs } from "./qualified-args.js";
import { runReleaseCommand } from "./release.js";
import { runReworkCommand } from "./rework.js";
import { runModeCommand } from "./run-mode.js";
import { runSelfDeployCommand } from "./self-deploy.js";
import { runTemplateCommand } from "./template.js";
import { runWebCommand } from "./web.js";
import { runWorkerCommand } from "./worker-wizard.js";
import { type CliHooks, runWorkflowCommand } from "./workflow.js";
import { runWorktreeCommand } from "./worktree.js";

export { parseAdminArgs, runAdminCommand } from "./admin.js";
export {
  agentNameFor,
  attachAssignment,
  projectSegment,
  projectShortCode,
  runAssignmentCommand,
  runDirectory,
  startAssignment,
  stopAssignment,
} from "./assignment.js";
export { CliError, EXIT } from "./errors.js";
export {
  humanActor,
  issueTokenForAssignment,
  resolveActor,
  resolveDataDir,
  resolveProject,
  runCommand,
} from "./host.js";
export { attentionCommand, inboxCommand } from "./inbox.js";
export type {
  CapturedOutput,
  CaptureOptions,
  CliIo,
  SpawnInheritOptions,
} from "./io.js";
export { parseLaunchArgs, runLaunchCommand } from "./launch.js";
export { runMergeCommand } from "./merge.js";
export { type LaunchPaths, resolveLaunchPaths } from "./paths.js";
export {
  type ProjectDeleteDeps,
  runProjectDelete,
  runProjectRestore,
} from "./project-delete.js";
export { runWebCommand } from "./web.js";
export { type CliHooks, runWorkflowCommand } from "./workflow.js";
export { runWorktreeCommand } from "./worktree.js";

const TOP_LEVEL_USAGE = [
  "cardigan — 卡片式多 Agent 协作开发系统",
  "  member add|list|update|deactivate|activate  管理全局成员（当前所有者）",
  "  employee add|list|update|deactivate|activate  管理全局员工",
  "  avatar list  列出内置头像素材库",
  "",
  "用法：cardigan <命令>",
  "身份：CARDIGAN_TOKEN 或全局 --token-file <0600 文件>（二选一）；不提供时以人类身份操作。",
  "编号：短号（C-34）按 --project / CARDIGAN_PROJECT 解析；完整编号（CDG-C-34、CDG-C-34#2）由代号决定项目，与 --project 不一致时报错。",
  "",
  "命令：",
  "  init             建库并执行迁移",
  "  self-deploy watch|roles|check-upgrade  主机自举部署监督器；只部署中心 main，配置仅来自主机",
  "  deploy adopt|pin|unpin  人工认领 main 区间、固定版本或解除固定；必填 --reason",
  "  config check     一次校验 merge-gate.yaml、run-capacity.yaml、runtime-workers.yaml（仅人类）",
  "  config merge-gate add  按模板给新项目写合并闸门段和执行器，不用重启（仅人类）",
  "  capacity show|resource|quota  资源名额和项目上限的数据库覆盖值，改后立即生效（仅人类）",
  "  maintenance begin|run|status|continue|end|abandon  人专用停服维护：暂停派活和自动部署，等在跑工作结束后停服，结束时核对并恢复",
  "  mode get|set normal|slow|rest [--until <时间>] [--patrol-interval <分钟>]  全局运行模式：正常、调慢巡检或休息（不派新 Run），到点自动回到正常（仅人类）",
  "  hc upgrade --version <版本>  人专用 hc 升级：核 SHA-256、分版本目录预置，经维护入口切换、冒烟，失败自动回退",
  "  project new      一条龙新建项目：项目名（可选 --repo 仓库地址）→ 仓库、配置、合并闸门、常驻 PM、开工需求卡；中断后重跑同一条命令接着做（仅人类）",
  "  project delete   删除项目：列出要删的内容、输入项目编号确认，自动备份数据库；--archive 只停用、可用 project restore 恢复（仅人类）",
  "  project create   创建项目（--code 必填，--template <项目模板> 按模板设置，或 --from <现有项目> 复制角色和偏好）；project code 查看或登记项目代号",
  "  project icon <项目> <emoji|--clear>  设置或清除项目图标（单个 emoji；清除后用默认图标；仅人类）",
  "  project copy-setup --from <现有项目>  复制现有项目的全部启用角色和项目偏好",
  "  project group    项目组：set <组名> --projects a,b,c | clear <组名> | list；同组常驻 PM 能只读对方卡片（仅人类）",
  "  project doctor   逐项检查新项目接入清单，列出缺失项（只读）",
  "  project github-bootstrap  建私有 GitHub 仓库或接入已有仓库：部署密钥、检查工作流、App 覆盖（--repo、--app-executor、--wait）",
  "  project-template list|show|create|update|activate|deactivate|apply  管理新建项目用的项目模板（内置“通用”；仅人类）",
  "  role             列出、查看、创建、复制、修改、停用、恢复和回退角色；upgrade --from-default 按默认包追加新版本",
  "  pm create        建常驻 PM Assignment 并签发 Token（--office / --ops）",
  "  pm start         一键启动 PM Office 与 PM Ops（已在运行就跳过）",
  "  pm rotate        把常驻 PM 换到 pm 最新版本（--office / --ops），事项转给新 Assignment",
  "  pm restart       重开常驻 PM 会话（--office / --ops），不暂停、不转交事项",
  "  host-ops create|start|rotate|restart  创建、启动、轮换或重开常驻主机运维（仅人类，不显示凭据）",
  "  preference get|set auto-merge-after  查看或修改超时自动合并偏好",
  "  preference get|set merge-confirm-snooze-default  查看或修改合并确认默认暂缓分钟数（默认 240）",
  "  preference get|set merge-confirm-stall-after  查看或修改 PM 合并确认停留告警分钟数（默认 60）",
  "  template list|show|add|copy|update|deactivate|activate|rollback  管理项目模板",
  "  rework request|confirm|keep  请求或由人逐次确认正式返工（精确绑定交付和本人撤回的审核）",
  "  decision answer <Q-n> --other <你的决定>  以“其他”回答任一待处理拍板（仅人类）",
  "  release record <版本> --commit <SHA> --decision <Q-n> --at <时间> --target <目标>  登记外部部署的发布，之后可写发版说明（仅人类）",
  "  card create      按模板建卡（默认 dev）",
  "  card done        用 --result 记录结果并完成人工完成的卡片，可重复 --file 附证据",
  "  card update      修改或取消卡片；--risk-tags 设置风险标签；--superseded-by <C-m> 标记取代（已完成卡片不能取消；见 cardigan card --help）",
  "  card sensitive   <C-n> on|off 标记或取消敏感：被标记卡片的合并确认一律由你亲自处理",
  "  comment add      发评论：--text <内容> 或 --text-file <路径>，可重复 --file 附文件，--note <说明>",
  "  attachment add   上传附件：--file <路径> [--note <说明>] [--kind evidence|artifact] [--basis <Q-n>] [--entry <C-n#k>]",
  "  machine          人专属机器登记/查看/更新/drain/check",
  "  capability guide set|get|list|delete  能力使用说明：能力键主说明、机器补充、项目级说明（仅人类）",
  "  worker add|resume|check|status|apply-config  接入 Linux worker（仅人类）",
  "  assign           建 Assignment 并在同一事务里签发 Token",
  "  token issue      给已有 active Assignment 重新签发 Token（先作废旧 Token）",
  "  human-action done 标记人已执行完 H-n",
  "  ext-message      查看外部通知状态或发送测试消息（仅限人类）",
  "  cpu-profile start|stop|status  主机私有 CPU 录制（仅人类；必须指定 --target）",
  "  needs-you        看待你拍板、待你执行的事项和知会（read 标为已读）",
  "  inbox            待投递和投递失败的通知（--assignment A-n 只看一个）",
  "  attention        升级通知与失联的 Assignment",
  "  assignment start|stop|attach|release|move  启动/停止/观察终端、释放 Assignment 或把未开始的指派换机；attach --interactive 接管输入，--print 只打印命令",
  "  merge status|confirm|hold|request|request-changes  查看、确认或暂不合并、重新发起确认、退回修改（--reason 必填）；PM 代确认中的合并也可直接处理；push-accept <H-n> 接受暂停推送里的外来提交",
  "  merge finish-undispatched <C-n> <attempt>  在线核实并收尾未派发的旧检查（仅人）",
  "  worktree diff|clean|keep      看 worktree 改动、强制清理或保留（M4）",
  "  web set-password 交互式设置 Workbench 登录密码（M5）",
  "  launch           按启动配置启动 Agent CLI（见 cardigan launch --help）",
].join("\n");

/** Real IO: process streams, real spawning, real filesystem. */
export function createProcessIo(): CliIo {
  return {
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    stdout: (text) => {
      process.stdout.write(`${text}\n`);
    },
    stderr: (text) => {
      process.stderr.write(`${text}\n`);
    },
    signals: {
      on: (signal, listener) => process.on(signal, listener),
      off: (signal, listener) => process.off(signal, listener),
    },
    spawnInherit: (command, args, options) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["inherit", "inherit", options.stderr ?? "inherit"],
      });
      const exit = new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (signal !== null) {
            resolve(128 + signalNumber(signal));
            return;
          }
          resolve(code ?? EXIT.failure);
        });
      });
      return {
        pid: child.pid,
        exit,
        kill: (signal) => {
          child.kill(signal);
        },
      };
    },
    captureCommand: (command, args, options) => {
      const result = spawnSync(command, args, {
        cwd: options.cwd,
        env: options.env,
        encoding: "utf8",
        timeout: options.timeoutMs,
      });
      return Promise.resolve({
        code: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      });
    },
    promptSecret: (question) => promptSecret(question),
    promptLine: async (question) => {
      const prompt = createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      try {
        return await prompt.question(question);
      } finally {
        prompt.close();
      }
    },
  };
}

/**
 * Ask for a secret without echoing it (M5 plan §0: `web set-password`).
 *
 * The prompt goes to stderr so a caller can still pipe the command's stdout.
 * On a TTY the terminal is switched to raw mode and nothing is echoed, which
 * also keeps the password out of the scrollback; on a pipe the first line is
 * read, so the command stays scriptable without accepting secrets in argv.
 */
async function promptSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);

  if (!stdin.isTTY) {
    let buffer = "";
    for await (const chunk of stdin) {
      buffer += String(chunk);
      const newline = buffer.indexOf("\n");
      if (newline >= 0) return buffer.slice(0, newline).replace(/\r$/u, "");
      if (buffer.length > 4096) break;
    }
    return buffer.trim();
  }

  return new Promise<string>((resolve) => {
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const finish = (result: string): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
      resolve(result);
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === "\r" || character === "\n") {
          finish(value);
          return;
        }
        if (character === "\u0003") {
          // Ctrl-C: leave the terminal usable and report an empty password,
          // which the command itself refuses.
          finish("");
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
          continue;
        }
        value += character;
      }
    };
    stdin.on("data", onData);
  });
}

/**
 * Dispatch one CLI invocation. Returns the process exit code; it never calls
 * `process.exit`, so tests can drive it with fake IO.
 */
export async function main(
  argv: readonly string[],
  io: CliIo = createProcessIo(),
  hooks: CliHooks = {},
): Promise<number> {
  try {
    ({ argv, io } = tokenFileOption(argv, io));
    if (argv[0] === undefined || argv[0] === "--help" || argv[0] === "-h") {
      io.stdout(TOP_LEVEL_USAGE);
      return EXIT.ok;
    }
    // C-675: full numbers (`SEN-C-34`) pick the project; see qualified-args.
    argv = resolveQualifiedArgs(argv, io, () => openCliStore(argv, io));
    authorizeCliInvocation(argv, io);
    const [command, ...rest] = argv as [string, ...string[]];
    if (command === "worker") return await runWorkerCommand(rest, io);
    if (command === "ext-message") return await runExtMessageCommand(rest, io);
    if (command === "launch") {
      return await runLaunchCommand(rest, io);
    }
    if (command === "self-deploy") return await runSelfDeployCommand(rest, io);
    if (command === "deploy") return await runDeployCommand(rest, io);
    if (command === "config") return await runConfigCommand(rest, io);
    if (command === "capacity") return await runCapacityCommand(rest, io);
    if (command === "maintenance") return await runMaintenanceCommand(rest, io);
    if (command === "hc") return await runHcCommand(rest, io);
    if (command === "mode") return await runModeCommand(rest, io);
    if (command === "member") return await runMemberCommand(rest, io);
    if (command === "employee") return await runEmployeeCommand(rest, io);
    if (command === "avatar") return runAvatarCommand(rest, io);
    if (command === "init" || command === "project" || command === "role") {
      return await runAdminCommand([command, ...rest], io);
    }
    if (command === "assignment") {
      return await runAssignmentCommand(rest, io);
    }
    if (command === "project-template")
      return await runProjectTemplateCommand(rest, io);
    if (command === "preference") return await runPreferenceCommand(rest, io);
    if (command === "cpu-profile") return runCpuProfileCommand(rest, io);
    if (command === "capability") return await runCapabilityCommand(rest, io);
    if (command === "template") return await runTemplateCommand(rest, io);
    if (command === "comment" || command === "attachment") {
      return await runContentCommand(command, rest, io);
    }
    if (command === "rework") return await runReworkCommand(rest, io);
    if (command === "decision") return await runDecisionCommand(rest, io);
    if (command === "release") return await runReleaseCommand(rest, io);
    if (command === "merge") return await runMergeCommand(rest, io);
    if (command === "web") return await runWebCommand(rest, io);
    if (command === "worktree") return await runWorktreeCommand(rest, io);
    if (command === "inbox") return inboxCommand(rest, io);
    if (command === "attention") return attentionCommand(rest, io);
    if (
      command === "work-item" ||
      command === "card" ||
      command === "assign" ||
      command === "token" ||
      command === "machine" ||
      command === "pm" ||
      command === "host-ops" ||
      command === "needs-you" ||
      command === "human-action"
    ) {
      return await runWorkflowCommand([command, ...rest], io, hooks);
    }
    io.stderr(`不认识的命令：${command}\n\n${TOP_LEVEL_USAGE}`);
    return EXIT.usage;
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr([error.message, ...error.details].join("\n"));
      return error.exitCode;
    }
    if (error instanceof LaunchConfigError) {
      io.stderr([error.message, ...error.details].join("\n"));
      return EXIT.usage;
    }
    io.stderr(
      `出错了：${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT.failure;
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  const table: Partial<Record<NodeJS.Signals, number>> = {
    SIGINT: 2,
    SIGTERM: 15,
    SIGHUP: 1,
    SIGQUIT: 3,
  };
  return table[signal] ?? 0;
}
