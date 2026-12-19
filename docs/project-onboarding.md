# 接入一个新项目

在控制主机上用运行 server 的账号操作（不要 sudo）。下文 `<p>` 是新项目编号，`<src>` 是作为模板的现有项目。每做完几步跑一次：

```sh
cardigan project doctor --project <p>
```

它只读数据库和主机私有配置，不读凭据、不联网、不连 worker，按下表逐项列出 `✓` 已完成、`✗` 缺失（附怎么做）、`!` 提醒、`?` 需人工核对、`-` 不适用；有缺失时退出码为 1。

**要重启 server 的只剩第 3 步改基线分支。** 第 7 步的 `merge-gate.yaml` 和第 19 步的 `run-capacity.yaml` 由运行中的 server 每 5 秒重新读取（`CARDIGAN_HOST_CONFIG_RELOAD_INTERVAL_MS` 可调），新项目、新机器和新的项目名额不用重启就生效；文件里先写了段落、项目后建，也会在项目建好后自动生效。重新读取只做**新增**：已经生效的项目段、机器和名额的改动仍要重启才生效，server 日志会提示。新文件只要带来一条新错误就**整份不生效**，旧配置照旧运行，日志里给出加载器的错误原文；`cardigan config check` 也能看到。

## 步骤

| 步骤 | 做什么 | 怎么做 | 要重启 |
|---|---|---|---|
| 1 | 仓库克隆到主机 | `git clone` 并检出基线分支 | 否 |
| 2 | 建项目、登记代号 | `cardigan project create <p> --code <代号> --template <项目模板>`（同时完成第 4、6 步，见下文“项目模板”；内置模板 `general`）。也可以 `--from <src>` 直接复制现有项目 | 否 |
| 3 | 登记仓库和基线 | `cardigan project set-repo --path <仓库> --base-branch <基线> --project <p>` | 改基线要（合并闸门在启动时读） |
| 4 | 角色 | 第 2 步带了 `--template` 或 `--from` 就已完成；否则 `cardigan project-template apply <项目模板> --project <p>` 或 `cardigan project copy-setup --from <src> --project <p>`。角色引用的启动配置必须在 `launch.yaml` 里 | 否 |
| 5 | 员工 | 员工是全局的：给现有员工加上本项目 `cardigan employee update <E-n> --projects <原项目>,<p>`（整表替换），或 `employee add`。常驻 PM 和主机运维各至少一名 | 否 |
| 6 | 项目偏好 | 同第 4 步一起设置。按项目模板时带上模板里的流程版本、高危路径和安全路径，**授权类不进模板**；用 `--from` 复制时**授权和门禁类都不复制**（见下）。不带的保持新项目默认，由人按需 `cardigan preference set … --project <p>` | 否 |
| 7 | `merge-gate.yaml` 项目段和执行器 | `cardigan config merge-gate add <p> --repo <owner/repo> [--push-key-file <相对路径> --known-hosts-file <相对路径>]`：按 [`templates/merge-gate-github-executor.yaml`](templates/merge-gate-github-executor.yaml) 写项目段、推送路线和**本项目专用**的执行器（一个执行器只服务一个项目）。GitHub App 身份沿用文件里唯一的一套；有多套时加 `--app-from <执行器>` 或显式给 `--app-id`、`--installation-id`、`--private-key-file`、`--bot-login`。推送路线用第 8 步生成的 `merge-gate/<p>.deploy-key` 和 `merge-gate/<p>.known_hosts`，所以要带推送路线时先做第 8 步。写之前用 server 的加载器校验，有新错误就不写并列出原因。项目要先在第 2 步建好 | 否 |
| 8 | GitHub 仓库、部署密钥、App | `cardigan project github-bootstrap --app-executor <执行器> [--repo <地址>] --project <p>`：没给地址就在 gh 登录的账号下建同名私有仓库；加可写部署密钥（`merge-gate/<p>.deploy-key`）；App 没覆盖仓库时在 Needs You 放安装链接，所有者装好后系统自动结项。同时完成第 9 步的主基线 | 否 |
| 9 | 每条基线加检查工作流 | 第 8 步已给 `--base-branch` 那条基线提交（已有不覆盖）；其它基线复制 [`templates/cardigan-check.yml`](templates/cardigan-check.yml) 到 `.github/workflows/cardigan-check.yml`，只换六步的命令；第 7 步的 `step_contract` 要与它一致 | 否（合同在第 7 步） |
| 10 | 常驻 PM Office、PM Ops、主机运维 | `cardigan pm create --office`、`pm create --ops`、`host-ops create`、`pm start`、`host-ops start`（都带 `--project <p>`） | 否 |
| 11 | 给常驻 PM 发开工指令 | 先建一张需求卡，在卡上评论点名 PM | 否 |
| 12–15 | 每台远程机器：配对向导、建账号、装 helper、开启远程派发、上线 | 按 [Linux](linux-worker.md)、[macOS](macos-worker.md) 手册；设备上建账号和装 helper 要 sudo。向导最后一步开启远程派发，再 `cardigan machine update <机器> --project <p> --status online` | 否 |
| 16 | `runtime-workers.yaml` 的 path、env | Workbench 向导开启远程派发时已写入；CLI 接入才手改。改动会换绑定指纹，第 17 步要重新登记 | 否 |
| 17 | `worktree-preparation.yaml` 准备证据 | 第 16 步定稿后，用 `--machine <机器>` 跑通一张小卡，按该 Run 的目标指纹登记 `<p>/<机器>`（键为 `target_fingerprint`、`os`、`arch`、`verified_at`、`expires_at`、`evidence_ref`）。没有它自动选机不会选这台 | 否 |
| 18 | helper 自动升级登记 | `sh deploy/enroll-helper-controller.sh prepare <p> <机器> --project-config`，再以 `activate` 运行一次，设备上 `sudo sh deploy/enroll-helper-worker.sh --project <p>` | 否 |
| 19 | 项目上限、资源名额 | 可选。优先用 `cardigan capacity quota <机器> <p> …`（写数据库，立即生效）；也可在 `run-capacity.yaml` 的 `machines.<机器>.projects.<p>` 新增，运行中自动读取，写错时整份不生效、原配置照旧 | 否 |

只用本机（`local`）的项目跳过 12–18。

## 项目模板

项目模板是新项目的一整套默认配置，按版本保存：角色（默认角色包引用，或完整的角色定义）、流程偏好（含流程版本、高危路径和安全路径）、自定义卡片模板和人可开的卡片模板、检查工作流 install/build/test/lint/deps/e2e 六步的命令、默认机器（本机 `local`）。

```sh
cardigan project-template list                                   # 编号、名称、内置或自建、版本、启停、在用项目数
cardigan project-template show <t> [--version <n>] [--yaml]      # 分块查看；--yaml 输出可编辑的内容
cardigan project-template create <t> [--name <名字>]             # 从空白新建
cardigan project-template create <t> --from-template <模板> [--version <n>]
cardigan project-template create <t> --from-project <项目>       # 把现有项目另存为模板
cardigan project-template update <t> --file <模板.yaml>          # 保存为下一个版本
cardigan project-template activate|deactivate <t>
cardigan project-template apply <t> --project <p>               # project create --template 中途失败后补套
cardigan project create <p> --code <代号> --template <t>
```

- **内置“通用”模板**（`general`）：默认角色包的全部角色（前端工程师以外的产出角色用 codex/`codex-astra`，其余用 claude-code/`claude-opus`；主机的 `launch.yaml` 里须有这两个启动配置，否则不套用并列出缺的）；流程版本 5，审核轮数 5、独立复核 3；高危路径 `.github/**`、`deploy/**`、`infra/**`、`migrations/**`、`db/migrations/**`，安全路径 `.github/**`、`deploy/**`、`infra/**`，发布和角色规则路径为空；人只能开需求卡；检查命令同 [`templates/cardigan-check.yml`](templates/cardigan-check.yml)；只用本机。内置模板只能复制，不能修改或停用。
- **另存现有项目**：取项目当前启用的角色（完整定义，记下来源项目和角色版本）、非授权类偏好、启用的自定义卡片模板和人可开的卡片模板；检查命令从项目基线的检查工作流里按步骤名读取，读不到的步骤沿用通用命令并在输出里列出。
- **版本**：每次 `update` 生成下一个版本，内容没变时不生成。建项目时把所选版本的值复制进项目，并记下用的是哪个模板的第几版；之后模板再改，已建的项目不受影响。启停不算修改，不升版本；停用的模板不能再用来建项目。
- **授权类偏好不进模板**，模板文件里写了会被拒绝，新项目保持默认，由人在新项目里自己设置：类别授权 `decision-delegation`；自动合并 `auto-merge`、`auto-merge-after`、`auto-merge-paused`；PM 代确认合并 `pm-merge-confirmation`、`pm-confirm-role-rule-implementations`、`pm-confirm-human-decided-merges`、`reviewer-browser`；代批加轮 `independent-review-limit-delegation`、`independent-review-limit-delegation-max`、`system-review-limit-raise`、`system-review-limit-max-raises`；PM 给所有者发私聊 `pm-owner-messages`。
- 模板只设置角色、偏好和卡片模板；检查命令和默认机器供后续的仓库引导和一条龙新建使用，现在合并闸门按第 7 步用 `config merge-gate add` 写、检查工作流按第 9 步手工配置。

## 用 `--from` 复制时不带的偏好

为了不把源项目已放宽的权限带到新项目，下面这些偏好不复制，由人在新项目里自己设置（`cardigan preference set <名字> … --project <p>`）；`project doctor` 第 6 步列出其中还没设的：

- 流程版本和路径门禁：`flow-version`、`high-risk-paths`、`auto-security-paths`、`role-rule-paths`、`system-merge-shadow-policy`（流程版本 ≥4 之前先设它）。默认的高危路径和安全路径是 Cardigan 仓库自己的路径，新仓库必须改。
- 类别授权：`decision-delegation`。
- 自动合并：`auto-merge`、`auto-merge-after`、`auto-merge-paused`。
- PM 代确认合并：`pm-merge-confirmation`、`pm-confirm-role-rule-implementations`、`pm-confirm-human-decided-merges`、`reviewer-browser`。
- 代批加轮：`independent-review-limit-delegation`、`independent-review-limit-delegation-max`、`system-review-limit-raise`、`system-review-limit-max-raises`。
- PM 给所有者发私聊：`pm-owner-messages`（在 Workbench 设置页开）。

其余偏好（审核轮数、合并确认的告警和暂缓时长、上下文阈值、机器偏好、跨卡只读、共享文件权限、人可开的卡片模板、催办等）照源项目复制。复制到已有项目时，目标项目原来设过、被源项目值覆盖的偏好会在命令输出里逐项列出。

## 仍需手工的部分

- 主机：第 1 步克隆；第 6 步设置授权和门禁类偏好；第 7 步跑 `config merge-gate add`；第 17 步登记证据（每台远程机器一条）。
- 所有者：第 8 步 App 没覆盖仓库时点一次 Needs You 里的安装链接。
- 目标仓库：主基线以外的基线提交工作流（第 9 步）。工作流增删、改名或调整步骤时，同时改第 7 步执行器的 `step_contract`。
- 设备：第 12–15、18 步里要 sudo 的部分。
