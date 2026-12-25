# 本地开发与启动配置

给参与开发 Cardigan 本身的人看：本地构建和检查、在临时数据目录里跑通一条卡片流程，以及启动配置（`launch.yaml`）和 `cardigan launch` 的完整说明。部署一台正式控制主机见 [README](../README.zh-CN.md#安装与部署)；参与开发的 Agent 必须遵守的规则见 [AGENTS.md](../AGENTS.md)。

## 构建和检查

使用 pnpm 11.7.0。项目通过 `devEngines.runtime` 自动下载并使用 Node 24，不需要修改系统 Node；运行工具时使用 `pnpm run` 或 `pnpm exec`。

```bash
pnpm install --frozen-lockfile
pnpm exec node -v
pnpm build          # tsc -b 构建所有包，再构建 Workbench 前端
pnpm test           # 先检查 packages/domain 测试文件的类型，再跑 vitest
pnpm lint           # biome，以及界面规则检查
pnpm check:deps     # 依赖方向检查
pnpm test:e2e       # 端到端测试（合并前由主机检查负责，本地一般不跑）
```

- 根 `tsconfig.json` 用 project references 构建所有包。包之间的依赖方向见开发方案 §20.2：`domain` 不依赖任何包、也不做 IO；新增包间依赖时，在调用方声明 `workspace:*` 和对应的 TypeScript reference。
- `pnpm check:deps` 检查生产源码，只允许引用更低层的内部包，并禁止领域包引入外部包或 Node IO 模块。测试文件不受生产源码的依赖规则约束。
- 改了 `packages/domain`（包括它的测试）时，除了 vitest 还要跑 `pnpm --filter @cardigan/domain test:types`。
- `pnpm --filter @cardigan/web dev` 启动 Workbench 前端的 Vite 开发服务器。要看有数据的界面，用合成数据：`pnpm fixture:generate` 和 `pnpm fixture:web`，见[界面验收合成数据](synthetic-ui-fixtures.md)。

## 在临时数据目录里跑通一条卡片流程

单机跑通一条卡片流程需要：数据库、控制面 server（Workbench + Card MCP 和后台循环两个进程）、Agent。数据库和 Token 都在主机侧（你自己的终端）管理，Agent 只拿到 Token。下面全部用临时目录，不碰真实的数据目录和配置目录。

```bash
pnpm build
alias cardigan="node $PWD/apps/cli/dist/bin.js"   # 或用 deploy/install-cli.sh 安装
export CARDIGAN_DATA_DIR="$(mktemp -d)"           # 默认是 ~/.local/share/cardigan
export CARDIGAN_CONFIG_DIR="$(mktemp -d)"         # 默认是 ~/.config/cardigan
```

1. 启动配置。内置项目模板 `general` 的角色引用 `claude-opus`（claude-code）和 `codex-astra`（codex）两个启动配置，先在 `$CARDIGAN_CONFIG_DIR/launch.yaml`（权限 600）里写好，格式见下文“启动配置”：

   ```yaml
   profiles:
     claude-opus:
       harness: claude-code
       model: opus
     codex-astra:
       harness: codex
       model: <模型>
   ```

2. 建库、建项目、员工和常驻 PM：

   ```bash
   cardigan init
   cardigan project create p-demo --code DEM --template general   # 套用默认角色包和推荐的流程偏好
   cardigan employee add --name <名字> --title <职位> --role pm --projects p-demo
   cardigan employee add --name <名字> --title <职位> --role coder --projects p-demo
   cardigan pm create --office --project p-demo   # 打印 Token，只显示一次
   ```

3. 建卡、指派、签发 Token。人默认只能开需求卡（story），先放开 dev 模板才能直接开开发卡：

   ```bash
   cardigan preference set human-card-templates dev on --project p-demo
   cardigan card create --template dev --title "示例卡" --goal "跑通一条流程" \
     --acceptance "测试通过" --repo example/repo --project p-demo
   cardigan assign W-1 --role coder --project p-demo   # 同时签发 Token，只显示一次
   cardigan token issue A-2 --project p-demo           # 需要时重新签发（旧 Token 立即作废）
   ```

4. 启动 server（两个进程，用同一份构建和同样的环境变量；都只监听 127.0.0.1）：

   ```bash
   CARDIGAN_RUNTIME_MODE=local node apps/server/dist/bin.js              # Workbench（默认 7781）和 Card MCP（默认 3004）
   CARDIGAN_RUNTIME_MODE=local node apps/server/dist/background-bin.js   # 派发、巡检、合并、检查、备份等后台循环
   ```

   `CARDIGAN_RUNTIME_MODE=local` 用当前账号运行 Agent，没有账号隔离，只用于开发；正式主机使用 `agent-ssh` 隔离模式（见 [deploy/README.md](../deploy/README.md)）。`CARDIGAN_MCP_PORT`、`CARDIGAN_WEB_PORT` 可以换端口。

5. Agent 侧把 MCP 端点指到 `http://127.0.0.1:3004/mcp`，用 `Authorization: Bearer <Token>` 认证；`whoami` 可以确认身份与允许的工具。也可以用 `cardigan assignment start A-2 --project p-demo` 让主机按启动配置起 Agent 终端，`cardigan assignment attach A-2 --project p-demo` 观察。

6. 用 `cardigan web set-password` 设置 Workbench 登录密码后，在浏览器打开 `http://127.0.0.1:7781` 看 Needs You 和卡片；终端里也可以用 `cardigan needs-you`、`cardigan human-action done <H-n> --text "结果"`。

`--project` 省略时取 `CARDIGAN_PROJECT`，再取数据库里唯一的项目；`--data-dir` 省略时取 `CARDIGAN_DATA_DIR`，再取 `~/.local/share/cardigan`。Token 不写文件、不进日志、不进幂等缓存，只在签发时打印一次，丢了就用 `cardigan token issue <A-n>` 重新签发（旧 Token 立即作废）。

## 启动配置与 `cardigan launch`

人和 Agent 用同一套配置启动 Agent CLI：接入点（Provider）描述 Harness 和地址，启动配置（Launch Profile）描述具体用哪个接入点、模型和参数。配置不进仓库，也不进数据库（开发方案 §10.2、§14）。

| 文件 | 内容 | 权限 |
|---|---|---|
| `~/.config/cardigan/launch.yaml` | 接入点和启动配置，不含密钥 | 0600 |
| `~/.config/cardigan/secrets.env` | 每行一个 `KEY=VALUE`，权限必须是 600 | 0600 |

用 `CARDIGAN_CONFIG_DIR` 可以换配置目录（做实验时用临时目录，别动真实配置）。`launch.yaml` 的字段：

```yaml
providers:
  of:
    harness: claude-code          # claude-code | codex | pi
    env:                          # 明文环境变量
      ANTHROPIC_BASE_URL: https://example.invalid
    secret_env:                   # 变量名 → secrets.env 里的键（只写名字）
      ANTHROPIC_AUTH_TOKEN: OF_AUTH_TOKEN
profiles:
  claude-of:
    harness: claude-code
    provider: of
    model: opus
    permission_mode: bypassPermissions   # 仅 claude-code
    auto_update: false                   # 仅 claude-code；false 时设 DISABLE_AUTOUPDATER=1
    args: ["--effort", "low"]           # 追加在 Cardigan 生成的参数之后
  codex-yolo:
    harness: codex
    provider: cx
    model: gpt-6-astra
    config:                              # 仅 codex：展开成 -c key=value
      model_reasoning_effort: low
    args: ["--yolo", "--no-alt-screen"]
  pi-deepseek:
    harness: pi
    provider_flag: deepseek              # 仅 pi：展开成 --provider
    model: deepseek-flash
    agent_dir: <Pi 配置目录的绝对路径>  # 仅 pi：设 PI_CODING_AGENT_DIR
```

字段放错 Harness（例如给 codex 写 `permission_mode`）会被拒绝，避免静默失效。`auto_update` 只在 claude-code 上有作用：写 `false` 会设 `DISABLE_AUTOUPDATER=1`，不写则不动 CLI 自己的更新设置；给 Agent 用的配置应显式写 `false`。

### 命令

```bash
cardigan launch --list                     # 列出启动配置
cardigan launch claude-of --print          # 只打印实际命令、环境变量和临时文件（密钥显示 ***）
cardigan launch check claude-of            # 检查 CLI 是否安装、版本、密钥是否齐全、密钥文件权限
cardigan launch check --online --smoke     # 另外在线列出模型并做一次冒烟；--metadata 检查模型元数据
cardigan launch claude-of                  # 在当前终端启动，标准输入输出和退出码原样传递
cardigan launch claude-of --cwd ~/projects/x -- --resume
cardigan launch import-claude-settings ~/.claude/settings.json --provider of
cardigan launch set-model <别名> <模型id>  # 改 launch.yaml 里 models.<别名>.id，并通知运行中的服务
cardigan launch reload                     # 校验后通知运行中的服务重新读取启动配置
```

想从源码目录直接跑：

```bash
export CARDIGAN_CONFIG_DIR="$HOME/.config/cardigan"
alias cardigan="node /path/to/cardigan/apps/cli/dist/bin.js"
```

### 各 Harness 生成什么

| Harness | 生成方式 |
|---|---|
| Claude Code | 在 `$XDG_RUNTIME_DIR/cardigan/`（没有就用 `~/.cache/cardigan/run/`）生成 `cardigan-<pid>-<随机8位>.<启动配置>.claude-settings.json`，权限 600，用 `--settings` 传入，CLI 退出后删除。接入点的 `env` 和解析后的密钥写进该文件的 `env`，不放进进程环境 |
| Codex | 只拼参数：`--profile <接入点>`、`-c key=value`（来自 `config`）、`-m <模型>`、`args`、`--` 之后的参数；不改 `~/.codex` |
| Pi | 拼 `--provider`、`--model`、`args`；需要时设 `PI_CODING_AGENT_DIR`；不改 `~/.pi` |

`cardigan launch` 从不写 `~/.claude`、`~/.codex`、`~/.pi`，也不改 shell 配置、不注入 MCP 配置。给 Assignment 起 Agent 时的 MCP 配置和 Token 由 `cardigan assignment start` 在运行目录里准备，不进仓库。

### 信号、并发与残留文件

- 文件名带 pid 和随机后缀，同一个启动配置并发启动多次不会互相覆盖，也不会删掉对方正在用的文件。
- CLI 运行期间父进程忽略 `SIGINT`/`SIGQUIT`（Ctrl+C、Ctrl+\ 由终端同时发给 CLI 自己），收到 `SIGTERM`/`SIGHUP` 时转发给 CLI；CLI 退出后父进程才删除临时文件，并原样返回 CLI 的退出码。所以 Ctrl+C 只打断 CLI，不会让 shell 提前拿回提示符。
- 每次 `launch` 开始前会清理运行目录里属主进程已经不存在的临时文件（例如上次被 `SIGKILL`）；`cardigan launch check <启动配置>` 会报告残留文件数量。

### 从现有的 shell 别名迁移

迁移由你自己执行，Agent 不碰你的真实配置：

1. 用 `cardigan launch import-claude-settings <原来的 settings.json> --provider <名字>` 把现有 Claude Code 网关配置转成接入点。名字里含 `TOKEN`、`KEY`、`SECRET` 的变量进 `secrets.env`，其余进 `launch.yaml`；命令只打印变量名，不打印值。
2. 按原来的别名补 `profiles` 条目（模型、权限模式、额外参数）。
3. 用 `cardigan launch <启动配置> --print` 核对命令与参数，再 `cardigan launch check` 确认 CLI 版本和密钥齐全。
4. 确认无误后，从 shell 配置里删掉对应别名，改用 `cardigan launch <启动配置>`。
5. `secrets.env` 若是从旧文件复制来的，执行 `chmod 600 ~/.config/cardigan/secrets.env`。

`launch.yaml` 和 `secrets.env` 都放在 `~/.config/cardigan/`（或用私有的 `cardigan-deploy` 管理），永远不要提交进仓库。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `packages/domain` | 领域模型、状态机和不变量，不做 IO |
| `packages/store` | SQLite 存储和迁移 |
| `packages/router` | 事件路由（先规则后 PM） |
| `packages/mcp-server` | Card MCP 工具与命令处理、Agent 附件助手 |
| `packages/roles` | 角色定义、默认角色包、各 Harness 的启动适配 |
| `packages/runtime-herdr` | 运行时适配（hc 终端） |
| `packages/git-service`、`packages/git-transport` | 主机侧 Git 服务和传输 |
| `packages/host` | 主机侧配置、巡检和部署 |
| `apps/server` | Workbench、Card MCP 端点和后台循环 |
| `apps/cli` | `cardigan` 命令 |
| `apps/web` | Workbench 前端（React） |
| `deploy/` | 主机和 worker 的安装、升级脚本 |
| `e2e/` | 端到端测试 |

完整说明见开发方案 §20。
