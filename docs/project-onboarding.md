# 接入一个新项目

在控制主机上用运行 server 的账号操作（不要 sudo）。一条命令完成：

```sh
cardigan project new <项目名>                                # 在 gh 登录的账号下建同名私有仓库
cardigan project new <项目名> --repo git@github.com:<账号>/<仓库>.git   # 接入已有仓库
```

可选：`--code <代号>`（不给就按项目名生成）、`--id <项目编号>`（不给就按项目名生成小写编号）、`--template <项目模板>`（默认内置 `general`）或 `--from <现有项目>`（复制现有项目的角色和偏好）、`--app-from <执行器>`（merge-gate.yaml 里有多套 GitHub App 身份时指定沿用哪一个）、`--path <克隆目录>`（默认 `<数据目录>/repos/<项目编号>`）、`--base-branch <基线>`（默认 `main`）、`--no-wait`（App 没覆盖仓库时不等）、`--employees E-1,E-2`（只把这些员工加进新项目）、`--pm-office <E-n>`、`--pm-ops <E-n>`、`--host-ops <E-n>`（指定常驻身份的员工，见下文“员工和常驻身份怎么选”）。

命令依次做下面这些事，每做完一步打一个 `✓`，进度记在数据目录的 `project-new/<项目编号>.json`：

| 步骤 | 做什么 | 对应附录 |
|---|---|---|
| 建项目、登记代号 | 自动生成编号和代号 | 第 2 步 |
| 角色和项目偏好 | 按项目模板套用，或从 `--from` 的项目复制 | 第 4、6 步 |
| GitHub 仓库、部署密钥和检查工作流 | 没给地址就建私有仓库；加可写部署密钥；空仓库推初始提交（README 和检查工作流），已有仓库缺工作流时补上 | 第 8、9 步 |
| GitHub App 覆盖仓库 | 没覆盖就在 Needs You 放安装链接并等着（最多一小时），所有者点链接装好后自动继续 | 第 8 步 |
| 仓库克隆到主机、登记仓库和基线 | 用部署密钥克隆，`set-repo` | 第 1、3 步 |
| 合并闸门 | 按模板写 `merge-gate.yaml` 项目段和本项目专用的执行器，App 身份沿用现有执行器；运行中的 server 自动读取 | 第 7 步 |
| 员工加上本项目 | 按下文规则选出员工和常驻身份，记进进度文件，再给选中的员工加上本项目 | 第 5 步 |
| 常驻 PM Office、PM Ops、主机运维 | 用选好的员工建好并启动 | 第 10 步 |
| 开工需求卡 | 建“开工：<项目名>”，在卡上点名 PM Office 下开工指令 | 第 11 步 |
| project doctor | 除远程机器几步外有缺项就停下并列出；开工需求卡已建，第 11 项显示 ✓ | — |

全程不手改 YAML、不重启 server。所有者最多点一次 Needs You 里的 App 安装链接。

**中途失败**：命令停在失败的那一步，写明原因，退出码 1。处理好后**重跑同一条命令**（同样的项目名），已完成的步骤只显示、不重做，不会重复建仓库、角色和常驻会话。续做时再给的选项要和第一次一致。

**员工和常驻身份怎么选**（Workbench 新建项目页用同一套默认值）：

- 加进新项目的员工：默认是角色属于新项目、在职的**通用**员工，其余算**专属**员工，不加，输出里列出。每名员工可以标记“新项目”：通用（加入）、专属（不加入）或自动（不标记）；在 Workbench 员工页点员工改，或用 `cardigan employee update <E-n> --staffing general|dedicated|auto`。标记优先；没标记时，服务**主项目**（主机上最早建立的项目，本机是 cardigan）的员工算通用，不服务主项目的算专属——比如 sensen 的“·森”员工，不管服务几个项目都不加；主机上只有一个项目时，它的员工都算通用。不限项目的员工本来就服务新项目，不用改。给了 `--employees` 就只加列出的员工（必须在职、角色属于新项目），标记不起作用。
- PM Office、PM Ops、主机运维各选一名：候选是在职、角色对、不是外接员工、会服务新项目的员工（也就是上面选出的通用员工，加上不限项目的员工）；优先选在主项目当**同一种**常驻身份的人，其次是在最多其它项目里当这种身份的人，一样多时选员工编号小的；没人在别处当过时，只有一个候选就用他；有多个候选时，先选在其它项目没有任何常驻身份的人，再按员工编号选，输出里写明是怎么选出来的；不满意可以用 `--pm-office`、`--pm-ops`、`--host-ops` 指定。外接员工持有的常驻身份不算“当过”。PM Ops 尽量不和 PM Office 是同一个人。指定的员工不存在、不在职、角色不对或是外接员工时，命令一开始就报出原因，什么都不建；指定的员工不在新项目里会被一起加进去（专属员工也可以这样指定）。
- 选择只做一次，记在进度文件里；续做时沿用第一次的结果，再给不同的选择会被拒绝。第一次是因为没有候选停下的，续做时可以补上这几个参数。

**检查命令**：新建的仓库和没有 pnpm 项目的已有仓库，检查工作流的六步命令都是 `true`，第一张卡的合并检查一定能通过；开工需求卡上会提醒 PM 在代码搭起来后按实际技术栈改 `.github/workflows/cardigan-check.yml` 和合并闸门的步骤命令。

**之后按需**：远程机器用 Workbench 的“加机器”向导加入（附录第 12–18 步）；授权类偏好（类别授权、自动合并、PM 代确认等）由人在新项目里设置。

`project new` 需要：主机 `gh` 已用所有者账号登录（有 repo 权限）；`merge-gate.yaml` 里已有至少一个 GitHub 执行器（新项目沿用它的 App 身份）；`launch.yaml` 里有模板角色用的启动配置。

### 主机访问 GitHub 要走代理时

控制主机直连 GitHub 不稳定时，在 `merge-gate.yaml` **顶层**配一次，所有项目共用，不用逐个仓库写 git 配置：

```yaml
github:
  proxy: http://127.0.0.1:7890   # 只支持 HTTP CONNECT 代理，必须写端口，不带账号密码
projects:
  ...
executors:
  ...
```

- 经代理的：候选推送和候选分支清理（GitHub HTTPS）、推到 `github.com` / `ssh.github.com` 的合并推送和推送前读远程分支（SSH 经代理的 CONNECT 隧道，由主机自带的 Node 小程序转发，不需要 nc）、GitHub 执行器的全部 API 请求（App 令牌、派发、查运行、下载日志），以及等 App 安装时的覆盖复检（server 定时复检和 `project new`、`project github-bootstrap` 里的检查）。推到其它主机的推送路线照旧直连；server 的其它网络请求不受影响。
- 之后用 `project new` 或 `config merge-gate add` 加的项目自动生效，第一次候选推送就走代理。
- 没有 `github` 段时行为和以前完全一样。值写错（不是 `http://<主机>:<端口>`、带账号密码、`github` 下有别的键）时整份文件无效，所有项目暂停合并，`cardigan config check` 能看到原因。
- 加上或改了代理要**重启 server**（已生效的项目段不在运行中重读）。
- 中心仓库里以前手工加的 `http.https://github.com/.proxy` 会被主机配置覆盖，可以删掉：`git -C <数据目录>/central/<p>.git config --local --unset http.https://github.com/.proxy`。比它更具体的键（例如带仓库路径的 `http.https://github.com/<owner>/<repo>.git.proxy`）会盖过主机代理，必须删掉。
- `project doctor` 第 7a 项核对本项目是否被主机代理覆盖，并列出中心仓库里遗留或会盖过主机代理的手工配置。
- `project new` 自己建仓库时的 `gh` 调用和部署密钥推送不读这项配置；那一步要走代理时，在运行命令的终端里设置 `HTTPS_PROXY`（只对 `gh` 有效，部署密钥推送仍直连），失败后重跑同一条命令即可续做。

## 仓库里的合并规则（.gitattributes）

主机在中心裸仓库里用 `merge-tree` 建候选、做预检和最终合并。git 在裸仓库里默认不读任何树里的 `.gitattributes`，所以主机合并时给 `merge-tree` 指定按“基线一侧”（ours：当前基线，批量合并时是叠到前一张卡之后的候选）的 `.gitattributes` 取规则：

- 规则要先合进基线才生效：卡片自己新加或改的 `.gitattributes` 不影响这张卡自己的合并，避免一张卡给自己改合并规则（例如把冲突文件设成 `merge=union` 悄悄并掉）。基线和卡两边规则不一致时一律以基线为准。
- 候选、预检、合并前试合（trialMerge）和最终合并都走同一处，结果一致。
- 中心仓库的 `info/attributes` 仍然优先于 `.gitattributes`。以前为应急手工写的规则在确认已写进基线的 `.gitattributes` 后可以删掉；`project doctor` 第 7b 项会列出还有几条。
- 需要主机 git ≥2.40（`GIT_ATTR_SOURCE`）。低于 2.40 时保持原来的行为（只读 `info/attributes`），server 日志提示一次，`project doctor` 第 7b 项提醒。

## 删除或停用项目

```sh
cardigan project delete <项目编号>             # 删除：先列出要删的内容，输入项目编号确认
cardigan project delete <项目编号> --archive   # 只停用，数据全部保留
cardigan project restore <项目编号>            # 恢复停用的项目
```

仅人类可用；`--confirm <项目编号>` 代替交互输入。删除依次做：

| 步骤 | 做什么 |
|---|---|
| 停用 | 项目从项目列表、派工和合并里消失（`--archive` 到这一步和下面两步为止） |
| 暂停会话 | 有终端的指派和常驻会话按 `assignment stop --hold` 停下 |
| 撤销 Token | 本项目全部 Token 失效 |
| 备份数据库 | `VACUUM INTO` 到 `<数据目录>/backups/project-delete/<项目编号>-<时间>.db`（0600），输出里给出路径 |
| 合并闸门 | 删 `merge-gate.yaml` 里本项目段，和只有它用的执行器；它的推送凭据文件随后删掉。App 私钥别的执行器在用，不删 |
| GitHub | 撤掉仓库上的部署密钥；仓库本身不删（主机 gh 没有 delete_repo 权限），输出里给出仓库设置页，由所有者决定。gh 用不了时加 `--skip-github`，按输出手工撤 |
| 数据库 | 一个事务里：删掉所有 `project_id` 或 `project` 等于本项目的行和项目本身；员工项目列表去掉本项目，只服务本项目的员工改为离职（列表保留原样，不会变空成“不限项目”）；设备登记去掉本项目；全局审计记一条 `project_deleted`。别的项目里提到它的记录和全局审计不动 |
| 目录和文件 | 数据目录下的 `repos/`、`central/`、`runs/`、`agent/*/`、`merge-gate/logs/`、`cleanup/` 里本项目的目录，进度文件、部署密钥和锁文件；agent-ssh 模式下 Agent 根目录（如 `/srv/cardigan-agent`）里的 `runs`、`repos`、`worktrees`、`builds`、`inputs`、`checks` 下本项目的目录。删不掉的列出来，退出码 1 |

运行中的 server **不用重启**：它在下一个事务里丢掉该项目的缓存；数据库对已删项目的写入一律忽略（直到再建同编号的项目），所以不会有行被写回。某一步失败时处理好后重跑同一条命令，从没做完的地方接着做。远程机器上的目录不在这里删。

## 附录：分步接入

`project new` 内部就是下面这些步骤；排查问题或要细调时可以分步执行。每做完几步跑一次：

```sh
cardigan project doctor --project <p>
```

下文 `<p>` 是新项目编号，`<src>` 是作为模板的现有项目。doctor 只读数据库和主机私有配置，不读凭据、不联网、不连 worker，按下表逐项列出 `✓` 已完成、`✗` 缺失（附怎么做）、`!` 提醒、`?` 需人工核对、`-` 不适用；有缺失时退出码为 1。

**要重启 server 的只剩第 3 步改基线分支和第 7a 步加改 GitHub 代理。** 第 7 步的 `merge-gate.yaml` 和第 19 步的 `run-capacity.yaml` 由运行中的 server 每 5 秒重新读取（`CARDIGAN_HOST_CONFIG_RELOAD_INTERVAL_MS` 可调），新项目、新机器和新的项目名额不用重启就生效；文件里先写了段落、项目后建，也会在项目建好后自动生效。重新读取只做**新增**：已经生效的项目段、机器和名额的改动仍要重启才生效，server 日志会提示。新文件只要带来一条新错误就**整份不生效**，旧配置照旧运行，日志里给出加载器的错误原文；`cardigan config check` 也能看到。

### 步骤

| 步骤 | 做什么 | 怎么做 | 要重启 |
|---|---|---|---|
| 1 | 仓库克隆到主机 | `git clone` 并检出基线分支 | 否 |
| 2 | 建项目、登记代号 | `cardigan project create <p> --code <代号> --template <项目模板>`（同时完成第 4、6 步，见下文“项目模板”；内置模板 `general`）。也可以 `--from <src>` 直接复制现有项目 | 否 |
| 3 | 登记仓库和基线 | `cardigan project set-repo --path <仓库> --base-branch <基线> --project <p>` | 改基线要（合并闸门在启动时读） |
| 4 | 角色 | 第 2 步带了 `--template` 或 `--from` 就已完成；否则 `cardigan project-template apply <项目模板> --project <p>` 或 `cardigan project copy-setup --from <src> --project <p>`。角色引用的启动配置必须在 `launch.yaml` 里 | 否 |
| 5 | 员工 | 员工是全局的：给现有员工加上本项目 `cardigan employee update <E-n> --projects <原项目>,<p>`（整表替换），或 `employee add`。常驻 PM 和主机运维各至少一名 | 否 |
| 6 | 项目偏好 | 同第 4 步一起设置。按项目模板时带上模板里的流程版本、高危路径和安全路径，**授权类不进模板**；用 `--from` 复制时**授权和门禁类都不复制**（见下）。不带的保持新项目默认，由人按需 `cardigan preference set … --project <p>` | 否 |
| 7 | `merge-gate.yaml` 项目段和执行器 | `cardigan config merge-gate add <p> --repo <owner/repo> [--push-key-file <相对路径> --known-hosts-file <相对路径>]`：按 [`templates/merge-gate-github-executor.yaml`](templates/merge-gate-github-executor.yaml) 写项目段、推送路线和**本项目专用**的执行器（一个执行器只服务一个项目）。GitHub App 身份沿用文件里唯一的一套；有多套时加 `--app-from <执行器>` 或显式给 `--app-id`、`--installation-id`、`--private-key-file`、`--bot-login`。推送路线用第 8 步生成的 `merge-gate/<p>.deploy-key` 和 `merge-gate/<p>.known_hosts`，所以要带推送路线时先做第 8 步。写之前用 server 的加载器校验，有新错误就不写并列出原因。项目要先在第 2 步建好 | 否 |
| 7a | GitHub 代理（可选） | 主机直连 GitHub 不稳定时，在 `merge-gate.yaml` 顶层写 `github: { proxy: http://<主机>:<端口> }`，所有项目共用，见上文“主机访问 GitHub 要走代理时” | 要 |
| 7b | 合并规则（`.gitattributes`） | 不用配置：主机 git ≥2.40 时，主机合并按基线上的 `.gitattributes` 取 `merge=union` 等规则；低于 2.40 时 `project doctor` 第 7b 项提醒升级，server 日志也会提示 | 否 |
| 8 | GitHub 仓库、部署密钥、App | `cardigan project github-bootstrap --app-executor <执行器> [--repo <地址>] --project <p>`：没给地址就在 gh 登录的账号下建同名私有仓库；加可写部署密钥（`merge-gate/<p>.deploy-key`）；App 没覆盖仓库时在 Needs You 放安装链接，所有者装好后系统自动结项。同时完成第 9 步的主基线 | 否 |
| 9 | 每条基线加检查工作流 | 第 8 步已给 `--base-branch` 那条基线提交（已有不覆盖）；其它基线复制 [`templates/cardigan-check.yml`](templates/cardigan-check.yml) 到 `.github/workflows/cardigan-check.yml`，只换六步的命令；第 7 步的 `step_contract` 要与它一致 | 否（合同在第 7 步） |
| 10 | 常驻 PM Office、PM Ops、主机运维 | `cardigan pm create --office`、`pm create --ops`、`host-ops create`、`pm start`、`host-ops start`（都带 `--project <p>`） | 否 |
| 11 | 给常驻 PM 发开工指令 | 先建一张需求卡，在卡上评论点名 PM | 否 |
| 12–15 | 每台远程机器：配对向导、建账号、装 helper、开启远程派发、上线 | 按 [Linux](linux-worker.md)、[macOS](macos-worker.md) 手册；设备上建账号和装 helper 要 sudo。向导最后一步开启远程派发，再 `cardigan machine update <机器> --project <p> --status online` | 否 |
| 16 | `runtime-workers.yaml` 的 path、env | Workbench 向导开启远程派发时已写入；CLI 接入才手改。改动会换绑定指纹，第 17 步的证据要重新验证 | 否 |
| 17 | 工作树准备证据 | 不用手工做。第 16 步定稿、machine check 通过后，自动选机会让本项目的一张卡在这台机器首发（同一时间只有一张），这次启动真实准备工作树成功后，主机自动登记并续期证据。首发在远程准备阶段失败时不登记，主机运维收到写明原因的待办，自动选机不再选它首发、照常选其它机器；修好后用 `--machine <机器>` 显式指派一张小卡，成功后恢复。也可以在 `worktree-preparation.yaml` 里按某次 Run 的目标指纹手工登记 `<p>/<机器>`（键为 `target_fingerprint`、`os`、`arch`、`verified_at`、`expires_at`、`evidence_ref`）。`project doctor` 第 17 步显示当前状态 | 否 |
| 18 | helper 自动升级登记 | `sh deploy/enroll-helper-controller.sh prepare <p> <机器> --project-config`，再以 `activate` 运行一次，设备上 `sudo sh deploy/enroll-helper-worker.sh --project <p>` | 否 |
| 19 | 项目上限、资源名额 | 可选。优先用 `cardigan capacity quota <机器> <p> …`（写数据库，立即生效）；也可在 `run-capacity.yaml` 的 `machines.<机器>.projects.<p>` 新增，运行中自动读取，写错时整份不生效、原配置照旧 | 否 |

只用本机（`local`）的项目跳过 12–18。

### 项目模板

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
- 模板只设置角色、偏好和卡片模板；检查命令供仓库引导使用（只在已有 pnpm 仓库时用，否则用空命令），`project new` 用它写检查工作流，默认机器是本机。

### 用 `--from` 复制时不带的偏好

为了不把源项目已放宽的权限带到新项目，下面这些偏好不复制，由人在新项目里自己设置（`cardigan preference set <名字> … --project <p>`）；`project doctor` 第 6 步列出其中还没设的：

- 流程版本和路径门禁：`flow-version`、`high-risk-paths`、`auto-security-paths`、`role-rule-paths`、`system-merge-shadow-policy`（流程版本 ≥4 之前先设它）。默认的高危路径和安全路径是 Cardigan 仓库自己的路径，新仓库必须改。
- 类别授权：`decision-delegation`。
- 自动合并：`auto-merge`、`auto-merge-after`、`auto-merge-paused`。
- PM 代确认合并：`pm-merge-confirmation`、`pm-confirm-role-rule-implementations`、`pm-confirm-human-decided-merges`、`reviewer-browser`。
- 代批加轮：`independent-review-limit-delegation`、`independent-review-limit-delegation-max`、`system-review-limit-raise`、`system-review-limit-max-raises`。
- PM 给所有者发私聊：`pm-owner-messages`（在 Workbench 设置页开）。

其余偏好（审核轮数、合并确认的告警和暂缓时长、上下文阈值、机器偏好、跨卡只读、共享文件权限、人可开的卡片模板、催办等）照源项目复制。复制到已有项目时，目标项目原来设过、被源项目值覆盖的偏好会在命令输出里逐项列出。

### 仍需手工的部分

- 主机：`project new` 已完成第 1–11 步；第 6 步的授权类偏好由人设置；第 17 步的证据由首发自动登记，只有首发失败时才要修复后显式指派一次。
- 所有者：第 8 步 App 没覆盖仓库时点一次 Needs You 里的安装链接。
- 目标仓库：主基线以外的基线提交工作流（第 9 步）。工作流增删、改名或调整步骤时，同时改第 7 步执行器的 `step_contract`。
- 设备：第 12–15、18 步里要 sudo 的部分。
