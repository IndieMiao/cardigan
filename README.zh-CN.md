# Cardigan

[English](README.md) | **简体中文**

> Your agent office：以卡片和时间线为中心、多个 AI 编程 Agent 一起开发软件的协作系统。

你和 PM Agent 讨论需求、查看进展、做需要人来做的决定；PM 规划任务、推动进度；开发、审核、设计、测试、主机运维等岗位 Agent 负责执行。所有协作都发生在**卡片**和它的**时间线**上，项目的状态始终有记录，不依赖某个人的聊天记录。

Cardigan 仍在积极开发中，Cardigan 自己就是用 Cardigan 开发的：它的卡片、审核和合并都走这里描述的流程。

## 怎么运作

自研控制面（唯一事实来源，含看板） + [Herdr](https://github.com/herdrdev/herdr)（Agent 运行时和人工接管层，即 `hc`） + 可插拔的 Agent CLI（Claude Code、Codex、Pi）。

- Agent 只通过 **Card MCP** 端点读写事实，每个 Agent 有自己限定范围的 Token。
- Herdr 只负责"按门铃"唤醒 Agent；门铃只带编号，详情由 Agent 通过 MCP 读取。
- 所有 Git 网络操作由主机发起。Agent 在自己的 worktree 里工作、只做本地提交，不持有 Git 凭据，也不推送。
- Agent 运行在与主机账号分开的专用系统账号下；在 worker 上每个项目各用一个账号。

## 核心概念

- **卡片和时间线。** 卡片写明目标和验收标准；工作项说明哪个岗位要产出或验证什么；交付、审核、拍板、评论和状态变化都是卡片时间线上的条目。需求卡可以拆成子卡，由人确认后开出。
- **岗位和员工。** 岗位（角色）定义 Agent 的说明、可用工具、能力，以及用哪个 Harness 和启动配置。Cardigan 自带默认角色包（pm、coder、前端工程师、reviewer、独立复核、设计师、UI/UX 设计师、设计总监、测试、host_ops），没有手改过的会自动升级。员工是有名字、职位和头像的身份，属于某个岗位；每次把工作指派给员工都会得到独立的会话和 worktree。
- **PM Office 和 PM Ops。** 每个项目有两个常驻 PM 会话。PM Office 是和你对话的那个：讨论需求、创建和修改卡片、解释阻塞、呈现拍板。PM Ops 在后台工作：规划建卡、安排负责人、处理异常。常驻的**主机运维**（host_ops）负责诊断机器和环境问题。
- **Needs You。** 需要人处理的事（拍板、合并确认、只有你能做的操作）都进 Workbench 的 Needs You，也可以同时推送到飞书。默认只有五类一定交给你：花钱、凭据和账号、删除真实数据、对外发布、你标记为敏感的卡；每一类都可以按项目授权给 PM 处理。
- **合并门禁和自动合并。** 交付就是一个 commit SHA。合并前主机在候选代码树上跑项目的检查（GitHub Actions 或其它配置好的执行器），每个必需的审核都要针对这个 SHA 通过。改到高危路径的交付还需要一名不是作者的独立复核员。开启自动合并时，所有门禁都通过的卡由系统直接合并并知会你；否则由你或 PM 确认。
- **多机 worker。** Agent 会话可以跑在控制主机上，也可以跑在配对接入的 Linux、macOS、SteamOS worker 上。机器上报能力（工具、SDK、安卓真机等设备），要求某种能力的工作项只会排到具备该能力的机器上。

## 安装与部署

Cardigan 运行在一台**控制主机**上：数据库、Workbench、Card MCP 端点、中心 Git 仓库和常驻 PM 会话都在这里。worker 是可选的，之后再加。

### 前置条件

- Linux 控制主机（Cardigan 自己跑在 x64 上）
- Node.js 24 和 pnpm 11.7.0（pnpm 会自动为仓库下载 Node 24）
- Git（建议 2.40 或更新）、Python 3、OpenSSH，以及一次性建账号用的 sudo
- Herdr core（`hc`），版本以 [`deploy/hc-version.json`](deploy/hc-version.json) 为准
- 已登录且有 repo 权限的 GitHub CLI（`gh`），以及用于合并检查的 GitHub App
- 至少一个 Agent CLI：Claude Code、Codex 或 Pi

### 步骤

1. **构建。** 用主机账号克隆仓库并构建：

   ```sh
   git clone <仓库地址> cardigan && cd cardigan
   pnpm install --frozen-lockfile
   pnpm build
   ```

2. **安装 `cardigan` 命令**（不要 sudo；写入 `~/.local/bin/cardigan`）：

   ```sh
   deploy/install-cli.sh --dry-run
   deploy/install-cli.sh
   cardigan --help
   ```

3. **建隔离的 Agent 账号**（要 sudo；先跑 `--dry-run` 和 `--check`）。前置条件和脚本会改什么见 [deploy/README.md](deploy/README.md)。

   ```sh
   sudo python3 deploy/install-agent.py --host-user <主机用户名> \
     --data-dir <数据目录> --agent-root <Agent 根目录>
   ```

4. **建数据库、设置 Workbench 密码：**

   ```sh
   cardigan init
   cardigan web set-password
   ```

5. **配置启动配置**：写在 `~/.config/cardigan/launch.yaml`，API 密钥放 `~/.config/cardigan/secrets.env`（两个文件权限都是 0600，永远不进仓库）。内置项目模板要用名为 `claude-opus` 和 `codex-astra` 的启动配置。用下面的命令核对：

   ```sh
   cardigan launch --list
   cardigan launch check
   ```

   文件格式见[本地开发与启动配置](docs/local-development.md#启动配置与-cardigan-launch)。

6. **运行 server。** 同一份构建、同样的环境变量起两个进程：`apps/server/dist/bin.js` 提供 Workbench 和 Card MCP 端点，`apps/server/dist/background-bin.js` 运行派发、巡检、合并、检查、备份和通知。用你的服务管理器运行这两个进程，环境用 Agent 安装器生成的那份。Cardigan 自己的主机用 `cardigan self-deploy watch` 监督这两个进程，它还会自动部署自己 `main` 上每次合并的提交，见[开发方案](docs/development-plan.md) §12.9。

7. **打开 Workbench。** 它只监听 `127.0.0.1:7781`（Card MCP 在 `127.0.0.1:3004`）。从别的设备访问用 SSH 隧道，例如 `ssh -L 7781:127.0.0.1:7781 <控制主机>`；或者放在 HTTPS 反向代理后面，并把这个来源写进 `CARDIGAN_WEB_PUBLIC_ORIGINS`。

改过 `merge-gate.yaml` 等主机配置文件后，用 `cardigan config check` 校验。

## 接入第一个项目

在控制主机上用运行 server 的账号操作（不要 sudo）：

```sh
cardigan project new <项目名>                                          # 在 gh 登录的账号下建私有 GitHub 仓库
cardigan project new <项目名> --repo git@github.com:<账号>/<仓库>.git   # 或接入已有仓库
```

一条命令完成：建项目和代号，套用默认角色和推荐的流程设置，准备 GitHub 仓库、部署密钥和检查工作流，克隆到主机，写合并闸门，加员工，启动 PM Office、PM Ops 和主机运维，并开一张开工需求卡。中途停下时按提示处理原因，再跑同一条命令，已完成的步骤会跳过。最多一次，Needs You 会请你在仓库上安装 GitHub App。

`project new` 需要：`gh` 已登录；模板角色用到的启动配置；`merge-gate.yaml` 里至少有一个 GitHub 执行器，新项目沿用它的 App 身份。接入第一个项目时，先用 `cardigan config merge-gate add` 并显式给出 App 身份写好这个执行器；完整步骤见[接入一个新项目](docs/project-onboarding.md)。

之后：

- 随时运行 `cardigan project doctor --project <p>` 列出缺的配置。
- 在 Workbench 打开开工需求卡和 PM Office 对话，或新建需求卡；处理 Needs You 里出现的事项。
- 授权类设置由你按项目设置，例如 `cardigan preference set auto-merge on --project <p>`。

## 接入一台 worker 设备

在新设备上用普通账号运行一行命令（不要 sudo），`<Workbench>` 换成你的 Workbench 地址：

```sh
curl -fsS https://<Workbench>/pair-device.py | python3 - https://<Workbench>
```

1. **设备**显示配对码、二维码，以及控制主机 `worker-known-hosts` 需要的一行主机公钥。把这一行加进控制主机的私有配置（不要 sudo）。
2. **Workbench** 扫码，或在“设置 → 机器”点“新设备接入（配对码）”输入配对码；选项目和名额，点“确认接入”，核对后“确认写入配置”。
3. **设备**列出一次性初始化要做的操作，输入 `yes` 和 sudo 密码后建专用账号和目录（**要 sudo**）。
4. **设备**管理员按手册装 hc、helper 和基础工具、配资源限额（**要 sudo**）；Workbench 自动复查九项检查。
5. 检查通过后看体检报告，在向导最后一步开启远程派发，再在控制主机上线（不要 sudo）：`cardigan machine update <机器> --project <项目> --status online`。
6. 之后用到哪个工具，在机器详情的“能力”表点“安装”，复制命令到设备上执行，再点“复查”。

每一步的细节、哪一步要 sudo、出错怎么办，见 [Linux](docs/linux-worker.md)、[macOS](docs/macos-worker.md)、[SteamOS](docs/steamos-worker.md) 手册。不走配对的手工接入和排障在各手册的“进阶/排障：手工接入”。

## 文档

大部分文档用中文写。

- [开发方案](docs/development-plan.md)：架构、领域模型、状态机和不变量、协议、安全模型和路线图
- [架构决策记录](docs/adr/)，以及 [docs/plans](docs/plans/) 下的任务计划
- [AGENTS.md](AGENTS.md)：参与开发 Cardigan 的 Agent 必须遵守的规则
- [本地开发与启动配置](docs/local-development.md)：构建、测试、临时的本地环境，以及 `launch.yaml` 和 `cardigan launch` 的完整说明
- [主机安装与运维](deploy/README.md)：Agent 账号、`cardigan` 命令、附件上限、隔离模式、外发预检、飞书通知
- [接入一个新项目](docs/project-onboarding.md)：`cardigan project new` 逐步做了什么，以及 `cardigan project doctor`
- worker：[Linux](docs/linux-worker.md)、[macOS](docs/macos-worker.md)、[SteamOS / Steam Deck](docs/steamos-worker.md)
- 设备与能力：[机器能力检查](docs/machine-capabilities.md)、[USB 接入安卓真机](docs/android-device.md)、[新增设备提供方](docs/device-providers.md)
- [飞书通知](docs/feishu-app.md)、[界面验收合成数据](docs/synthetic-ui-fixtures.md)、[Workbench 界面规范](docs/design/ui-guidelines.md)

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm lint
pnpm check:deps
```

技术栈：TypeScript、pnpm workspace、SQLite、React。参与开发前先读 [AGENTS.md](AGENTS.md) 和[本地开发](docs/local-development.md)。

## 许可证

[Apache License 2.0](LICENSE)
