# 接入一台 macOS worker

新的 Mac（Apple Silicon）按下面的“快速上手”接入：在 Mac 上跑一行命令，在 Workbench 确认，Mac 自己完成初始化，检查通过后上线，用到哪个工具再装哪个。后面的“进阶/排障：手工接入”是原来的逐步手工路径，用于不走配对的接入、核对现场或排障。

以下 `example`、`worker-a`、`cg_example`、UID/GID、域名及目录都是示例，实际值写私有配置。每个项目使用独立非管理员账号、组、HOME、工作根和 hc 状态，不复用个人桌面或 CI 账号。控制主机与 worker 使用同一版本 Cardigan 发行文件；Mac 上 root 持有的发行目录以下为 `/opt/cardigan`。快速上手里的 `<Workbench>`、`<机器>`、`<项目>` 换成自己的 Workbench 地址、机器编号和项目编号。

## 快速上手：一行命令配对接入

只支持 Apple Silicon（arm64）；Intel Mac 不支持，也不使用 Rosetta。

| 步骤 | 在哪里 | 做什么 | 要 sudo |
|---|---|---|---|
| 0 | 控制主机、Mac | 一次性准备 | 打开“远程登录”要管理员 |
| 1 | Mac | 运行配对命令 | 不要 |
| 2 | 控制主机 | 登记 Mac 的 SSH 主机公钥 | 不要 |
| 3 | Workbench | 确认接入、确认写入配置 | 不要 |
| 4 | Mac | 运行一次性初始化脚本 | **要**（输入一次密码） |
| 5 | Mac、控制主机 | 准备签名 App、hc、helper、基础工具和并发配置 | Mac 上**要**；控制主机不要 |
| 6 | Workbench、控制主机 | 检查通过、开启远程派发、上线 | 不要 |
| 7 | Workbench、Mac | 按需装工具 | 见第 7 步 |

### 0. 准备（一次性）

控制主机（运行 Cardigan 的 Linux 机器）：

- Workbench 经 Tailscale Serve 在 tailnet 内可以访问，下文写作 `https://<Workbench>`；MCP 地址同样对 tailnet 可见（见[第 4 节](#4-worker核心所有权资源与-mcp)）。
- 配置目录（默认 `~/.config/cardigan`）里有控制主机专用的 SSH 密钥 `worker-key` 及公钥 `worker-key.pub`，必须是 Ed25519。还没有时按[第 1 节](#1-控制主机预览与私有配置)的 `ssh-keygen` 命令生成，不需要 sudo。

Mac：

- 有 `python3`（Apple Command Line Tools 自带）和 `curl`。
- 装好 Tailscale 并登录同一个 tailnet；tailnet 访问规则放行控制主机 → Mac 的 TCP 22，以及 Mac → 控制主机的 Serve 端口。
- 在“系统设置 → 通用 → 共享”打开“远程登录”（需要管理员）；如果限制了允许的用户，初始化后把专用账号加进去。
- 你在 Mac 上的账号是管理员，能用 sudo（第 4、5 步用）。

### 1. Mac：运行配对命令（不要 sudo）

用普通账号在“终端”运行，不要加 sudo：

```sh
curl -fsS https://<Workbench>/pair-device.py | python3 - https://<Workbench>
```

命令上报主机名、系统、架构、tailnet 地址、一个空闲的账号编号和硬件概况，然后显示二维码、配对码（`XXXX-XXXX`，10 分钟内有效，只能用一次）、确认页链接，以及控制主机 `worker-known-hosts` 需要的一行 `<机器> ssh-ed25519 <公钥>`；本机 22 端口没有 SSH 服务时只给提示。浅色背景的终端加 `--light`。找不到 `tailscale` 命令或没有登录时给出指引后退出，这时可以用 `--address <地址>` 指定控制主机连这台 Mac 用的 tailnet 地址。配对这一步不改动 Mac。

### 2. 控制主机：登记 Mac 的 SSH 主机公钥（不要 sudo）

把上一步显示的那一行追加到控制主机配置目录里的 `worker-known-hosts`（权限 0600）。在向导里改了机器编号时，把开头换成新编号。这一行是在 Mac 自己的屏幕上读到的，相当于[第 1 节](#1-控制主机预览与私有配置)要求的“通过可信渠道取得主机公钥”；不要用 `ssh-keyscan` 的输出代替。

### 3. Workbench：确认接入（不要 sudo）

1. 用手机扫二维码或打开确认页链接；也可以在“设置 → 机器”点“新设备接入（配对码）”，手动输入配对码。
2. 选项目和名额（这台机器同时跑几个 Agent，默认 1），点“确认接入”。一个配对码只接入一个项目；其它项目在接入完成后用“添加 worker”追加。
3. 核对生成的配置预览，点“确认写入配置”。

只有所有者的人类登录会话能确认。不确认就离开不会写入任何东西，配对码到期自动作废。

### 4. Mac：一次性初始化（要 sudo）

确认写入配置后，Mac 上的命令自动取得为这份配置生成的初始化脚本，先列出将做的操作。核对后输入 `yes`，再输入你的 sudo 密码；脚本用 `sudo python3 -IB -` 从标准输入运行，不写入磁盘。sudo 验证没通过时不做任何改动，按回车可以重试。跑完后结果报给 Workbench，向导自动开始九项检查。

脚本具体做什么、遇到冲突怎么办，见下文“初始化脚本做什么”。

### 5. Mac 和控制主机：工具、helper 与并发配置

初始化脚本只建账号和目录，不装软件。下面几项仍要人准备：

- Mac（**要 sudo**）：原生 arm64 的 Python 3.12 或更新版本、Git、Node 24、pnpm 11；按[第 3 节](#3-worker工具和-helper)在 Mac 现场安装并验证固定版本的 Herdr Core 签名 App，为专用账号建 `hc` 链接、装 helper。App 首装和首次局域网许可要在专用账号的现场会话里完成。
- 控制主机（不要 sudo）：按[第 4 节](#4-worker核心所有权资源与-mcp)在私有 `run-capacity.yaml` 里写这台机器的 `limit` 和 `max_limit`，并重载控制主机配置。

Workbench 向导的“目标机命令”列出这台机器要执行的命令，可以逐条复制。检查停在工具、helper 这几步时页面每 15 秒自动复查，做完会自动往下走；停在其它步骤时点“继续检查”。

### 6. 检查通过、开启远程派发、上线（不要 sudo）

九项检查全部通过后，向导显示体检报告：Mac 自报的系统、CPU、内存、磁盘、GPU，已验证的能力，以及建议安装的工具。然后：

1. 在向导最后一步“开启远程派发”：点“预览开启”，核对只给这台机器的绑定开启远程派发，勾选确认后开启。也可以先不开，直接点“完成”。
2. 新登记的机器状态是离线。在控制主机的人类终端把它设为在线，再检查一次：

   ```sh
   cardigan machine update <机器> --project <项目> --status online
   cardigan machine check <机器> --project <项目>
   ```

   检查通过后，这台机器按名额接收派发。之后在 Workbench 机器详情里可以“立即检查”“排空/恢复”和修改名额。

### 7. 按需装工具

在“设置 → 机器”打开这台机器，“能力”表列出主机能力目录里适用于它的能力及状态（已验证、已过期、未验证）。`node`、`godot`、`blender`、`android.sdk`、`android.emulator`、`browser.chromium` 未验证时，行末有“安装”：

1. 点“安装”，点“复制命令”。
2. 在 Mac 上执行复制的命令。命令写的是专用账号用户目录下的位置（`~/.local`、`~/Android/Sdk`）。
3. 回到对话框点“复查”；验证通过后该行的“安装”按钮消失。

一次性初始化建的账号里，HOME、`~/.local` 和 `~/.local/bin` 由 root 持有（0750），专用账号自己写不进去，所以对话框里往这几处写的命令目前会因权限失败。在这一点修好之前，按[第 3 节](#3-worker工具和-helper)由管理员（**要 sudo**）把工具装到 root 持有的位置，再链接进 `~/.local/bin` 或加进绑定的 `path`，然后点“复查”。某个工具检测不到只是不登记这项能力，不影响机器健康和其它派发。

接 USB 安卓真机见[接入一台安卓真机](android-device.md)；其它外接设备的框架见[设备提供方](device-providers.md)。

### 初始化脚本做什么

初始化脚本只做以下操作（HOME 为 `/Users/cg_<项目>`，工作根为 `/Users/cardigan-workers/<项目>`，安装配置写在 `/Library/Cardigan`。）：

- 建专用组和账号（向导给定的 UID/GID，无密码、shell `/bin/sh`、不加入其它组）；
- 建 HOME、工作根及固定的私有目录，属主和权限同[第 2 节](#2-worker专用账号和安装布局进阶排障手工命令)；
- 把控制主机公钥写成 `.ssh/authorized_keys`（root:项目组 0640，带 `restrict`）；
- 写认领标记和安装配置，用随附的安装器先 `--check` 再 `--apply`（私有目录、锁文件和 `worker-primitives.py`）；
- 只有专用账号执行 `sudo -n -l` 被要求输入密码时，才写入 `cardigan-worker-<账号>`，内容仅 `Defaults:<账号> listpw=never`（经 `visudo -cf` 校验，不授予任何命令）。

账号、组、UID/GID、目录或文件已存在时，它列出冲突后停下，不做任何改动，也不接管已有账号。中途失败时列出已创建的内容和删除命令，不自动撤销。它不装其它软件、不改 `/etc/sudoers`、不含凭据；hc、helper、Node 等工具和资源配置仍按第 3、4 节准备。只想配对、不在设备上初始化时，给 `pair-device.py` 加 `--no-init`。

## 已配对机器加项目

机器已经服务过别的项目（`runtime-workers.yaml` 里已有它的条目）时，给新项目接入只在控制主机跑一条命令（不要 sudo）：

```sh
cardigan worker add --project <新项目> --machine <机器> --admin <设备上能 sudo 的账号>
```

命令依次做下面这些事，中途不需要人到设备上手工改：

1. **生成接入配置。** 没有 `worker-<机器>-<新项目>.yaml` 时，照这台机器在 `runtime-workers.yaml` 里的条目（地址、端口、密钥、主机公钥、跳板原样照抄）和第一个已接入项目的设置生成：账号 `cg_<项目>`（`-`、`.` 换成 `_`），UID 和 GID 取同一个数，比同机已有账号都大，并经已有项目的 SSH 只读查询设备上未被占用；HOME、工作根和 helper 路径按同机布局（`/Users/cardigan-workers/<项目>`）；PATH 里指向旧账号 HOME 的目录换成新账号的；`env` 和远程派发开关不照抄。hc 会话名按新项目生成 `<项目>-<机器>`，socket 路径超过 103 字节时依次退到项目名、`cg-<6 位摘要>`；与同机已有绑定或草案重名时报 `worker_session_taken`、不生成配置。已有项目的 `helper_node`（Cardigan 自用的 Node 24，见 docs/linux-worker.md 第 3 节）照抄，检查时同样要求它是原生 arm64。经跳板走回连隧道的机器，自动取同机已用端口（含还没合入的草案）之后的下一个端口。已有草案时直接用它，不重新生成。
2. **跑九项检查。** 新账号还不存在时停在 SSH 或账号一步，打印**一行设备命令**，在控制主机的终端执行：它用你自己的账号把一次性设置脚本 `scp` 到设备，再 `ssh -t` 上去 `sudo` 运行，期间输入一次 sudo 密码；设备和跳板的主机公钥按 `worker-known-hosts`、`worker-jump-known-hosts` 钉死。没给 `--admin` 时命令里是 `<管理员>`，换成设备上能 sudo 的账号。
3. **等待并自动复查。** 打印命令后每 15 秒复查一次，最多等 `--wait` 分钟（默认 30，`--wait 0` 不等）；同一行只打印一次。中途退出后重跑同一条 `worker add` 接着做，不会重新生成配置。
4. **追加运行配置。** 九项检查都通过后，把新绑定追加进 `runtime-workers.yaml`：命令自己加锁（与 Workbench 向导同一把锁），原子替换，只加这一条，其它机器、项目和注释原样保留；条目已在且相同时不改动，不同时报冲突、不覆盖。远程派发保持关闭。
5. **机器检查。** 最后跑一次 `cardigan machine check`，退出码即其结果。之后照第 6 步开启远程派发、上线。

macOS 上另有两点：

- 新账号第一次被 SSH 登录时，系统会把 HOME 的属主改成账号自己，目录检查因此失败。设置脚本在新建账号后会等控制主机第一次登录（最多 15 分钟），看到属主变化就改回 root:项目组 0750 再退出；`worker add` 在等待期间复查，会自动通过。以后系统更新等原因再次改动 HOME 或 `~/.local/bin` 时，重跑同一行设备命令即可。
- 没有 cgroup，设置脚本不写资源上限；资源上限仍是控制主机 `run-capacity.yaml` 里这台机器的 `limit`、`max_limit`，已配对的机器已经有。

设备命令运行的设置脚本是第 4 步初始化脚本的扩展版，除了建账号、目录、`authorized_keys`（走回连隧道时只多一个 `permitlisten="127.0.0.1:<端口>"`）、认领标记、安装配置和 `listpw=never` 以外，还会：

- 按**控制主机当前发行版**安装 `worker-files.py`、`worker-git.py` 和 `libexec/agent-tools` 下的两个附件工具（root:项目组 0750），不读设备上可能过期的 `/opt/cardigan/deploy`；`worker-primitives.py` 与随附版本不同时先替换；
- 把同机已有账号 `~/.local/bin` 里 root 持有的工具（`hc`、`herdr-core`，以及 `claude`、`codex`、`pi` 这些 Agent harness 的链接）照样放进新账号的 `~/.local/bin`；指向旧账号 HOME 的链接和账号自己写的文件不带过去。

设置脚本可以重复执行：账号、认领标记和安装配置都已存在且与计划完全一致时，跳过创建，只把被改成账号自己持有的 HOME、`.ssh`、`.local`、`.local/bin` 改回 root、换掉过期的 helper、补上缺的附件工具和 `listpw` 设置。账号或文件与计划有任何不一致时列出冲突后停下，不做任何改动。检查停在工具（例如设备上根本没装 Node）、MCP（tailnet 访问规则）等设置脚本管不到的步骤时，按该步打印的下一操作处理，命令会在等待期间自动接着复查。

“一次把项目接到所有已登记机器”的入口暂未提供：每台机器各需一行设备命令，先逐台运行上面的命令；多台可以在不同终端同时跑，`runtime-workers.yaml` 的追加互不覆盖。

## 进阶/排障：手工接入

在已运行 Cardigan 的 **Linux 控制主机**上使用 `cardigan worker add/check/status/resume`，接入 Darwin arm64（Apple Silicon）worker。向导只读探测，不安装软件、不执行特权操作、不请求密码、不签发 Token。Intel Mac 返回 `worker_macos_arm64_required`；不使用 Rosetta。

### 1. 控制主机：预览与私有配置

CLI 安装见 [部署说明](../deploy/README.md#安装-cardigan-命令)。在人类终端运行，不设置 `CARDIGAN_TOKEN`、`MCP_TOKEN` 或 `--token-file`：

```sh
# 项目已存在时不重复创建
cardigan project create example --code EXA
cardigan worker add --project example --machine worker-a --host worker.invalid --dry-run
export CARDIGAN_CONFIG_DIR="$HOME/.config/cardigan"
install -d -m 0700 "$CARDIGAN_CONFIG_DIR"
umask 077
# 已有专用密钥时复用，不覆盖
ssh-keygen -t ed25519 -N '' -f "$CARDIGAN_CONFIG_DIR/worker-key"
```

`--dry-run` 不读配置、不打开数据库、不建子进程、不写文件、不联网。真实探测用 `check`。配置目录及祖先不得为链接或允许其它普通账号改写。通过可信渠道从 Mac 控制台取得 `/etc/ssh/ssh_host_ed25519_key.pub` 与指纹，核对后将 `worker-a ssh-ed25519 <公钥>` 写入私有 `worker-known-hosts`（0600）。只将控制主机 SSH 公钥交给 Mac 管理员，不自动信任 `ssh-keyscan`。

创建 `$CARDIGAN_CONFIG_DIR/worker-worker-a-example.yaml`（0600）：

```yaml
version: 1
uid: 2201
home: /Users/cg_example
mcp_url: https://control.example.ts.net/mcp
hc_version: 0.1.21
# 默认 15000；范围 1000–60000 毫秒
timeout_ms: 15000
launchd: # 旧服务标识；仅用于确认它已撤下，不再安装 LaunchDaemon
  label: dev.cardigan.example
  hc_path: /Users/cg_example/.local/bin/hc
runtime:
  version: 1
  machines:
    - id: worker-a
      os: macos # 也接受既有 darwin；登记及草案统一写 darwin
      arch: arm64
      host: worker.invalid
      port: 22
      identity_file: /absolute/private/worker-key
      known_hosts_file: /absolute/private/worker-known-hosts
      host_key_alias: worker-a
      projects:
        - project_id: example
          user: cg_example
          gid: 2201
          alias: example-worker-a
          session: cg
          retired_launchd_label: dev.cardigan.example
          root: /Users/cardigan-workers/example
          path: /Users/cg_example/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
          generation: initial
          mcp_url: https://control.example.ts.net/mcp
          mcp_timeout_ms: 10000
          publication:
            header_max_bytes: 65536
            file_max_bytes: 1048576
            batch_max_bytes: 8388608
            timeout_ms: 30000
          python: /opt/homebrew/bin/python3
          file_helper: /Users/cardigan-workers/example/libexec/worker-files.py
          git_helper: /Users/cardigan-workers/example/libexec/worker-git.py
```

将身份文件改为真实绝对路径；YAML 不展开变量、`~` 或 shell rc。`--host` 必须与配置一致。PATH 必须显式包含 `/opt/homebrew/bin`；hc 与 herdr-core 都指向下一节安装的签名 App 可执行文件。发布限额仅约束启动材料，沿用 Linux 向导合同；两处 MCP 地址必须一致。

Android 项目可在私有 `runtime-workers.yaml` 对应的 `machines[].projects[]` 条目中加 `env`（与 `path` 同级；使用向导时也在输入的同一绑定中填写）：

```yaml
env:
  ANDROID_HOME: /Users/cg_example/Library/Android/sdk
  ANDROID_AVD_HOME: /Users/cg_example/.android/avd
```

不要在这里写 `ANDROID_ADB_SERVER_PORT`：同一台机器上的多个 Run 会共用一个 adb 服务，一个 Run 关掉 adb 会断开别人的模拟器。改在 `run-capacity.yaml` 的机器条目里配置 `adb_slots`，系统给每个 Run 分配自己的 adb 端口和模拟器端口，Run 结束后关闭（见 [C-679 计划](plans/C-679.md)）。机器配了 `adb_slots` 而绑定仍写着这一项时，启动时忽略它，控制面启动日志会给出警告。

`env` 只传给该项目在该机器上新启动的 Run 和能力检查命令，不修改账号的登录环境，也不分配端口或设备。用工具的绝对路径；如需按名称找到 `adb`，把 SDK 的 `platform-tools` 目录加到绑定的 `path`，不要设置 `env.PATH`。变更前先清退使用旧绑定的会话，再重新检查机器能力。省略 `env` 或填写 `{}` 保持原行为。

每个绑定最多 32 项。键以大写英文字母开头，后续限大写字母、数字、下划线，总长不超过 64。不得使用凭据名（含 `TOKEN`、`SECRET`、`KEY`、`PASSWORD`，或 `MYSQL_PWD` 这类密码名），也不得覆盖账号、启动器、加载器或资源策略变量（如 `HOME`、`PATH`、`LD_*`、`OPENSSL_*`、`EDITOR`、`CARDIGAN_*`、`ADB_SERVER_SOCKET`）。值必须是无控制字符的字符串，每值最多 1024 个 UTF-8 字节，合计最多 8192 字节。端口等数字要加引号；不会展开 `$HOME` 或执行 shell。**不要在这里放凭据**：值会进入启动材料，校验变量名不能判断值是否保密。


macOS 省略 `session` 时，向导在草案中填入短名 `cg`；每项目独立账号和 HOME 保证状态分离。显式会话名保留，不自动改名。固定版本 hc 在未配置路径覆盖时使用 `HOME/.local/state/herdr-core/<session>/<session>.sock`，holder 使用同目录的 `<session>.holder.<8 位十六进制标识>.sock`。两条完整路径按 UTF-8 字节计算，macOS 上限均为 **103 字节**；holder 比主 socket 多 16 字节，主 socket 未超限也可能被拒绝。向导在草案与资源检查中拒绝超限，原因码为 `worker_macos_socket_path_too_long`。优先缩短 `session`，并按第 5 节重新确认配置；HOME 本身过长则由管理员重新规划独立账号目录。连接入口清除外部 XDG/HC 环境，并把 `HC_SOCKET` 固定为上述默认路径，避免本地 shell 或 hc 配置文件重定向 socket。

在控制主机私有 `$CARDIGAN_CONFIG_DIR/run-capacity.yaml` 合入并设文件权限 0600：

```yaml
machines:
  worker-a:
    limit: 1
    max_limit: 1
```

两项必须显式设置为正整数且 `limit <= max_limit`，向导不会接受其它机器条目或默认值代替。`max_limit` 约束数据库覆盖；示例为 1，可按实际预算调整。重载控制主机配置，再用 `cardigan machine show worker-a --project example` 核对有效 `max_assignments`。向导只能核对配置文件，不能证明运行中的控制主机已重载；常驻角色和人手显式启动的既有容量例外不变。

若同一台机器还能同时运行几个任务，可由人在该机器配置下增加 `resources`，例如 `resources: { ios.simulator: 1, blender: 2 }`。键为能力名（不带版本），值为正整数；未列出的资源不限。资源在同一物理机上跨项目共用。一个工作项即使多次声明同一能力，也只占一个名额；所需资源有一个已满，整个 Run 就留在原机排队，不会先占其它资源。显式启动也不能越过资源上限。修改后重载控制主机；不会抢占已开始的 Run。升级前已启动的任务没有资源快照时，按本次启动可能用到的资源保守计数。若同一任务撤回后重试，旧记录没有精确的撤回时点：上一轮派发后到本轮派发前出现过的需求都可能计入；重试尚未派发时也会保留名额。缺少可核对的记录时，该任务在本机每种已配置资源上各占一个名额，直到原占用结束。

占用 `ios.simulator` 的 Run 结束后，系统在该机器上以项目账号关闭这个 Run 期间启动的 iOS 模拟器（`simctl shutdown`），关闭确认前不把模拟器名额给下一个 Run，最多保留 10 分钟。残留的模拟器由主机运维用 `host_ops_stop_orphan_processes` 按指派或按 UDID 关闭并删除（见 [C-1029 计划](plans/C-1029.md)）。

### 2. worker：专用账号和安装布局（进阶/排障：手工命令）

以下是一次性初始化脚本所做操作的手工版本，用于不走配对的接入、核对现场或排障。

**同机第二个项目**沿用机器编号，不复用第一个项目的账号、UID、主组、HOME、工作根或认领标记。逐项替换下例的 `example`、`cg_example` 和 UID/GID，在 `/Library/Cardigan/worker-<项目>.json` 建 root 所有、0600 的新文件；文件名中的项目必须和正文、两份认领标记一致。同机已有 `worker.json` 的绑定原样保留，不复制为同项目的新文件，不覆盖它的内容。

安装前可用 `sudo /usr/bin/python3 -IB /opt/cardigan/deploy/install-macos-worker.py --check` 逐项只读检查：每个配置单独输出，任一失败总退出码非零。修复时用 `--project <项目> --check` 和 `--project <项目> --apply` 明确选中一项；同名冲突拒绝操作，其它绑定仍可检查。旧 `--config` 命令继续有效。控制主机为每个（项目、机器）保留各自的向导配置，在同一机器登记下添加项目绑定，不替换其它项目。

管理员先安装 Apple Command Line Tools（提供 Git/lipo）、原生 arm64 Python 3.12 或更新版本、Node 24、pnpm 11，开启系统设置中的远程登录并授权专用账号。先核实示例 UID/GID 和账号名空闲；以下只创建新账号，已有账号不要照抄修改：

```sh
sudo dscl . -create /Groups/cg_example
sudo dscl . -create /Groups/cg_example PrimaryGroupID 2201
sudo dscl . -create /Users/cg_example
sudo dscl . -create /Users/cg_example UniqueID 2201
sudo dscl . -create /Users/cg_example PrimaryGroupID 2201
sudo dscl . -create /Users/cg_example NFSHomeDirectory /Users/cg_example
sudo dscl . -create /Users/cg_example UserShell /bin/sh
sudo install -d -o root -g cg_example -m 0750 /Users/cg_example
sudo install -d -o root -g wheel -m 0755 /Users/cardigan-workers
sudo install -d -o root -g cg_example -m 0750 /Users/cardigan-workers/example
sudo install -d -o root -g cg_example -m 0750 /Users/cg_example/.ssh /Users/cg_example/.local /Users/cg_example/.local/bin
sudo install -d -o cg_example -g cg_example -m 0700 /Users/cg_example/.config /Users/cg_example/.cache /Users/cg_example/.local/state /Users/cg_example/.local/share
```

账号使用独占主组；macOS 目录服务会自动附带 `everyone`（GID 12）、`localaccounts`（61）、`_lpoperator`（100）。`id -Gn` 出现这三组本身不会阻塞接入，无需删除系统默认成员关系。向导、安装器和运行时隔离检查共用规则：核对系统账号库及本地 `dscl` 记录的组名、GID，并用 `dsmemberutil getuuid -G` 交叉核对 UUID；`GroupMembership` 中显式列出账号（含别名）、`GroupMembers` / `NestedGroups` 中列出账号 UUID 都拒绝。组记录允许包含系统别名（如 everyone 的 BUILTIN\Everyone），但必须含预期组名。everyone/localaccounts 为隐式根组，不接受嵌套；_lpoperator 至少直接嵌套其中一个根组，其它嵌套组（如 _lpadmin→admin）用 `dsmemberutil checkmembership` 按 UUID 核查递归成员关系，只有明确确认账号不是成员才接受。目录服务不可读、必要身份字段缺失或身份不符时拒绝，不仅凭组名放行。Linux 仍只允许主组。

按 Q-870，另允许系统公共文件夹组 `com.apple.sharepoint.group.<数字>`，编号和 GID 可因机器而异。必须通过上述组名/GID/UUID 身份核验，无本账号名、别名或 UUID 的直接成员关系，且 `NestedGroups` 非空、仅直接引用已核验的 everyone/localaccounts。显式加入共享组、空或未知嵌套、混合其它组、循环、自定义递归或经过 _lpoperator 间接继承都拒绝；不自动修改共享配置。

账号不得属于 admin、wheel、staff、com.apple.access_ssh、其它项目组或有 sudo 授权；这些组即使嵌套 everyone 也不放行。SSH 远程登录策略如额外加入组会被检查拒绝，应由管理员调整授权方式，不能绕过专用组检查。将控制主机公钥安装为 `.ssh/authorized_keys`，root:cg_example、0640，建议加 `restrict`。账号登录、模型订阅登录由人在现场完成，不在命令行或项目中保存密码。

这些组表示系统默认的通用、本地账号、打印及公共文件夹共享成员关系，不是管理员授权；系统打印和公共共享访问能力仍然存在，不能视作“无任何系统权限”。它们不能用作项目私有目录的共享组或 ACL 授权依据。项目命名空间仍须独占主组、0750，私有目录仍须 0700 且无 ACL；不得给这些组增设 sudo、远程访问或其它特权授权。元数据检查不能证明整台机器无额外授权，现场仍须核对系统策略，并按既有 B8 流程以合成目录完成同机项目账号双向读、列举、写和 socket 拒绝实测；未实测不登记隔离通过。

`dscl` 与系统账号库、实际进程 UID/GID/组必须一致；sudo 只执行 `sudo -n -l` 查询，并要求明确拒绝。目录通过 stat/openat 和 Darwin ACL API 核验；不使用 Linux ACL 工具。HOME 与命名空间为 root 持有，私有状态/项目叶目录为专用 UID 持有。遇到 ACL 或父链冲突先核对，不递归改写已有个人目录。

创建安装器所需的新标记和配置；三个文件已有任意一个就停止并人工核对：

```sh
sudo install -d -o root -g wheel -m 0700 /Library/Cardigan
sudo /opt/homebrew/bin/python3 - <<'PY'
import json, os
root = '/Users/cardigan-workers/example'
def create(path, value, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    os.fchmod(fd, mode)
    with os.fdopen(fd, 'w') as out:
        json.dump(value, out)
create('/Users/cg_example/.cardigan-project', {'project': 'example', 'uid': 2201}, 0o644)
create(root + '/.cardigan-worker', {'project': 'example', 'uid': 2201, 'home': '/Users/cg_example'}, 0o600)
# APFS 的 /Users 位于 Data 卷；mount 填实际挂载点，volume 取该挂载点的 f_fsid。
mount = '/System/Volumes/Data'
create('/Library/Cardigan/worker-example.json', {
    'account': 'cg_example', 'uid': 2201, 'project': 'example', 'root': root,
    'mount': mount, 'volume': str(os.statvfs(mount).f_fsid),
    'minimum_free_bytes': {'root': 1073741824, 'work': 1073741824},
    'timeout_ms': 15000
}, 0o600)
PY
sudo /opt/homebrew/bin/python3 /opt/cardigan/deploy/install-macos-worker.py --project example --check
sudo /opt/homebrew/bin/python3 /opt/cardigan/deploy/install-macos-worker.py --project example --apply
```

安装器核对挂载/卷、空间、账号、认领标记及文件冲突，创建项目目录、锁和基础 helper，重复执行不替换锁 inode。示例使用 Git 所见的 `/Users/...` 规范目录名，避免 `/var`、`/etc` 符号链接及 `/Users/Shared` 的可写 sticky 父链；实际卷布局不同则同步调整 HOME、root、mount 和认领标记，不更改系统共享目录权限。

`mount` 必须是工作根实际所在卷的挂载点，可先用 `/sbin/mount` 核对；`volume` 填在本机对该挂载点读取的 `str(os.statvfs(mount).f_fsid)`，不要照搬其它机器或卷的值。APFS firmlink 下 `/`、`/System/Volumes/Data` 与 `/Users` 的 `st_dev` 可能相同，Python `os.path.ismount('/System/Volumes/Data')` 也可能返回假；安装器和运行时路径检查因此在打开的目录上核对系统报告的挂载点及 `f_fsid`。**工作根和 HOME 用 `/Users/...`，只有 `mount` 填 `/System/Volumes/Data`**；不能用 `/` 和系统卷编号来绕过检查。外置卷也须已挂载且确为工作根所在卷；卷身份不符或根盘、工作盘任一空间不足都会停止。

### 3. worker：工具和 helper

在专用账号的显式 PATH 下核验 Node 24、pnpm 11、Git、Python、hc；向导先用 Apple `lipo` 核对 arm64，再运行版本检查。允许 arm64、Apple 原生 arm64e，以及包含这两类切片的 universal 二进制；拒绝 x86-only、未知脚本解释器或 Node 实际架构不符。不要从个人 shell rc 借 PATH。

由人在 Mac 现场安装固定签名 App。归档地址与 SHA-256 **只取当前发行的 `deploy/hc-version.json` 中 `macos-aarch64`**；不要使用 Intel 包或 `machine add --install` 代装：

```sh
# 在 Mac 的普通操作员终端下载到新目录，不覆盖已有文件
/opt/homebrew/bin/python3 - <<'PY'
import hashlib, json, pathlib, tarfile, tempfile, urllib.request
m = json.loads(pathlib.Path('/opt/cardigan/deploy/hc-version.json').read_text())
target = m['targets']['macos-aarch64']
root = pathlib.Path(tempfile.mkdtemp(prefix='cardigan-hc-'))
archive = root / 'hc.tar.gz'
request = urllib.request.Request(target['url'], headers={'User-Agent': m['download_user_agent']})
with urllib.request.urlopen(request, timeout=30) as source, archive.open('xb') as out:
    while chunk := source.read(65536): out.write(chunk)
assert hashlib.sha256(archive.read_bytes()).hexdigest() == target['sha256']
with tarfile.open(archive) as tar: tar.extractall(root / 'unpacked', filter='data')
print(root / 'unpacked' / 'Herdr Core.app')
PY
```

管理员先核对现有 `/Applications/Herdr Core.app`，未安装才将上述已验证的 App 安装到该位置（保留签名和目录结构，root 持有；不要覆盖其它人在用的版本）。用系统签名工具验证：

```sh
codesign --verify --deep --strict -R '=anchor apple generic and identifier "dev.herdr.core" and certificate leaf[subject.OU] = "2W9652Q7QR"' '/Applications/Herdr Core.app'
# 仅创建缺失链接；已存在时先核对，ln 不加 -f
sudo ln -s '/Applications/Herdr Core.app/Contents/MacOS/herdr-core' /Users/cg_example/.local/bin/hc
sudo ln -s '/Applications/Herdr Core.app/Contents/MacOS/herdr-core' /Users/cg_example/.local/bin/herdr-core
sudo install -o root -g cg_example -m 0750 /opt/cardigan/deploy/worker-files.py /Users/cardigan-workers/example/libexec/worker-files.py
sudo install -o root -g cg_example -m 0750 /opt/cardigan/deploy/worker-git.py /Users/cardigan-workers/example/libexec/worker-git.py
```

`worker-primitives.py` 由安装器安装，三个 helper 必须为不同路径且与控制主机发行文件摘要一致。App 首装及首次局域网许可必须由人在**专用账号**的现场会话完成；允许局域网访问后再验证无头服务。原因码 `worker_macos_app_setup_required` / `worker_macos_local_network_required` 指向这一步。向导不点击许可、不关闭 Gatekeeper/SIP、不申请无关的录屏或辅助功能权限；检查通过不表示模型账号已登录。

### 4. worker：核心所有权、资源与 MCP

固定采用 **hc 经 SSH 自管核心**，不再安装系统 LaunchDaemon。控制主机的 Darwin hc 注册入口只执行签名 App 内的 `connect --session <绑定会话>`，保留真实 `SSH_CONNECTION`，清理其它继承环境。hc 自己负责脱离 SSH 进程、会话锁和核心恢复；控制主机不另行 `serve`、删除 socket/lock 或接管旧进程。没有图形会话也不伪造一个图形登录。首装/许可、注销/重启后的实际可用性仍需现场核验。

hc **v0.1.21** 源码固定提交为 `1b0393f80c35b1dae34f37934d33d0144a8fc8d7`（Apache-2.0），核对结果如下：

| 机制 | 核对结果与源码 |
|---|---|
| connect | [cli.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/cli.rs#L700) 调用 connect_for_app；[macos_session.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/platform/macos_session.rs#L56) 在非 GUI 会话使用 connect_or_start。Unix 没有 no-autostart 参数/环境开关；HC_RUNTIME 不是禁止启动开关 |
| serve 与 GUI launchd | [macos_launchd.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/platform/macos_launchd.rs#L119) 在真实 SSH 环境跳过 GUI launchd；其它入口尝试 gui/UID，成功则当前进程退出，失败才直接运行。直接把 serve 放在 KeepAlive 下不能保证它永远前台常驻 |
| SSH 持久化 | [unix.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/platform/unix.rs#L201) spawn_detached 调用 setsid、stdin/stdout 接 /dev/null，stderr 写 core.log；[macos_launchd.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/platform/macos_launchd.rs#L148) 明确保留 SSH 启动的这一生命周期 |
| 锁与残留 socket | [client.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/client.rs#L85) 先连接，失败后核对其它 socket、等待 core.lock，再尝试启动；[server.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/server.rs#L43) 只有抢到锁的 serve 才绑定 socket，输家以 0 退出；[unix.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/platform/unix.rs#L91) 由胜者移除旧 socket 再绑定。不能人工删持有中的 core.lock，否则会破坏互斥 |
| 核心退出 | [holder.rs](https://github.com/herdrdev/herdr-core/blob/1b0393f80c35b1dae34f37934d33d0144a8fc8d7/crates/herdr-core/src/holder.rs#L436) 有终端时自带延迟恢复；无 holder 时下一次 connect 启动。故即便另写只连 socket 的代理，也不足以保证外部 LaunchDaemon 是唯一监管者 |

向导和每次新的 hc SSH 连接均只读检查旧服务：`/Library/LaunchDaemons/<label>.plist` 必须不存在（符号链接也拒绝），`launchctl print system/<label>` 必须返回 113，错误明确为 `Could not find service "<label>" in domain for system`。权限不足、超时、其它错误、服务仍加载或只停服务但保留 plist 均拒绝。此检查不自动卸载或删除服务。

`launchd.label` 现在表示需要撤下的旧服务，须与绑定 `retired_launchd_label` 相同；绑定未填时默认 `dev.cardigan.<项目编号>`。新机器也保留这一检查，防止以后误装旧示例。自定义旧服务须填写实际 label；其它同账号的外部 hc 启动服务也由操作员撤下。机器检查连接的是本项目独立账号和绑定 session；Linux 入口与已有 alias 原样保留。

#### 从旧 LaunchDaemon 迁移（张良现场执行）

以下全部为示例值，替换成私有配置实际值。先在控制主机执行 `cardigan machine drain worker-a --project example`，等待本机全部活跃 Run/会话按正常流程结束；有未确认退出的会话时不要继续。停用远程派发，保存旧配置。迁移会改变 Darwin 目标指纹，不能把旧 runtime_ref 改绑到新会话。

在 Mac 管理员终端核对旧 label 后，卸载服务并把 plist 归档到 LaunchDaemons 目录以外（目标目录必须是本次新建的；已有目录时停下核对）：

```sh
sudo mkdir -m 0700 /var/root/cardigan-core-migration
sudo launchctl bootout system/dev.cardigan.example
sudo mv /Library/LaunchDaemons/dev.cardigan.example.plist /var/root/cardigan-core-migration/
launchctl print system/dev.cardigan.example
```

预期最后一条返回 113 且显示上述 service not found。若服务原本没有加载，先确认这一事实再归档文件，不用重启服务来凑流程。不要删除 hc 状态目录、终端数据或 core.lock。

在专用账号的真实 SSH 会话中，用与旧核心一致的 HOME/session/socket 执行 `hc server stop`（该命令对不存在的核心不自举）；核对旧核心退出。已经缩短 session 时也核对原会话，勿留下另一个 session 的活跃终端。运行配置与向导配置填写相同的新 session、retired_launchd_label 和新 generation，保持远程派发关闭，然后按第 5 节确认配置。

```sh
# 在专用账号 SSH 会话中；示例旧 session 为 cg，按实际旧值替换
HC_SESSION=cg HC_SOCKET="$HOME/.local/state/herdr-core/cg/cg.sock" \
  '/Applications/Herdr Core.app/Contents/MacOS/herdr-core' server stop
```

控制主机用**与服务相同的本地 hc 环境**查看 `hc machine ls --json`。旧 Darwin alias 的 target 与新入口不同，会故意报 `invalid_launch`，不会自动覆盖。确认该 alias 没有任何活跃引用后执行 `hc machine rm example-worker-a`（仅忘记连接登记，不停止远端终端），重载控制主机配置，再执行 `cardigan machine check worker-a --project example`，由新入口登记。不要执行 `hc machine update`，它会尝试安装/升级远端二进制；本卡没有更改 hc 版本。

##### 迁移收尾

1. 确认第 5 节的配置核对已完成。由人本人在控制主机私有 `runtime-workers.yaml` 中，给本机对应的项目绑定加回迁移期间删除的 `allow_remote_launch: true`，然后重载配置。向导不写这个字段；自 C-451 起，单独加回它不会触发 `worker_config_conflict`。
2. 在控制主机恢复接单并依次检查（沿用本节示例机器和项目）：

   ```sh
   cardigan machine update worker-a --project example --status online
   cardigan worker check --project example --machine worker-a
   cardigan machine check worker-a --project example
   ```

3. `worker check` 的九项检查全部通过且 `machine check` 显示 `launch_enabled=true` 后，用一张真实小卡验证远程派发、提交回传、预检、审核与合并。小卡通过且无活跃 Run 后，再由人在 Mac 前分别锁屏、注销、重启各一次；每次从控制主机重跑上面的 `machine check`，确认无须桌面登录或手工启动核心。

#### 现场验收与预期输出

1. `cardigan worker check --project example --machine worker-a`：九步均 passed；resources 不再要求常驻 LaunchDaemon。`launchctl print system/<旧 label>` 仍是明确的 113。保留失败原始日志供排查，不把任意非零当成服务不存在。
2. 恢复接单后，连续执行三次 `cardigan machine check worker-a --project example`：均 `launch_enabled=true`，不出现 runtime_timeout/runtime_unavailable。关闭所有管理 SSH 连接再检查一次；用专用账号 `ps -u <账号> -o pid,ppid,command` 核对该 session 只有一个 serve 核心（connect 可有多个，holder 不是重复核心），core.log 没有本次新增 GUI bootstrap 125。不同 session 不算同一核心。
3. 仅在无活跃终端时，用专用账号的同 HOME/session/socket 环境执行 `hc server stop`，再运行 machine check：恢复成功，新核心唯一。不要手工制造或删除生产 socket；残留 socket 与锁争用由确定性夹具覆盖。
4. 发起一个正常空 Run，确认模型凭据、MCP、工作目录和完成回报均正常；保留 run_id。空 Run 不替代迁移收尾的真实小卡验收；重启后首次连接按需启动，不要求开机预先运行 hc。
5. 修改向导私有 YAML 的合法配置后先 resume：预期 worker_config_changed 和带新摘要的确认命令；核对后执行该命令，旧记录留档、所有步骤重查。错误摘要不能通过，物理机器/已应用配置冲突不能绕过。

现场结果须记录软件 SHA、hc 版本、命令/退出码、三次检查与断开 SSH/重启的结果；本卡本地的 Python/Unix socket 合成夹具不等于真实 Mac 实测通过。

macOS 没有 Linux cgroup 的 CPU/内存硬隔离。Run 并发上限及 Background 优先级只表达各自限制，不保证共用 CI 隔离；需要硬隔离的共享模式不在支持范围。每 Run 测试并发按主机限流配置执行，不用压测验证。

MCP 与 [Linux worker](linux-worker.md#4-worker资源与-mcp) 相同：worker 与控制主机加入同一 tailnet，管理员核对 Tailscale Serve 的 HTTPS `/mcp` 转发及来源权限。向导从 worker 发无 Token 请求，要求 TLS 验证成功且返回 401；启动时另做真实鉴权。200/403/重定向/证书错误/超时都不能算通过，不降低为 HTTP。首次局域网许可失败请现场处理，不把 401 等同于 GUI/TCC 已验收。

### 5. 控制主机：add、续跑、check 和 status

```sh
cardigan worker add --project example --machine worker-a --host worker.invalid
cardigan worker status --project example --machine worker-a
cardigan worker resume --project example --machine worker-a
cardigan worker check --project example --machine worker-a
```

新机器登记为 offline；已有身份/状态/容量/标签保持原值。`resume`、重复 `add` 和 `check` 都重新核验事实，`status` 只显示 journal 历史。配置摘要改变会拒绝续跑并给出 `worker resume --confirm-config <当前完整摘要>`。先核对新旧配置、确认没有旧目标的活跃引用；如已应用的 runtime-workers.yaml 与新配置冲突，先由操作员按停派发/清退旧会话流程核对并同步，确认参数不会绕过冲突。再执行打印的确认命令：旧 journal 与草案保存为新的 `*.history.json`，仅替换本项目草案，全部步骤重查；不能用旧 passed 代替现场事实。确认后的中途失败可 resume；若写草案前进程崩溃，重新执行同一确认命令。`check` 不登记、不发布草案、不启用远程派发。

journal 与草案在 `$CARDIGAN_CONFIG_DIR/worker-onboarding/worker-a/`，目录 0700、文件 0600，沿用 [Linux 向导的恢复合同](linux-worker.md#5-控制主机add续跑check-和-status)。管理员核对草案后才合入 `runtime-workers.yaml`，保留其它机器/项目；`allow_remote_launch` 仍须按远程启动门禁显式启用。检查通过不会自动启用机器或改变 Assignment。

#### 检查浏览器能力

运行 `cardigan machine check worker-a --project example` 刷新，`cardigan machine show worker-a --project example` 查看上次结果。`browser.chromium` 优先在控制主机 `launch.yaml` 的 `browser.browsers_path` 中查找 Playwright 安装的 Chromium 或无头浏览器。目录名指 **Run 所在机器**的路径；该账号能执行浏览器并读到版本号即可，不需要向缓存建链接。CLI 只查服务已接受的配置目录；配置无法读取、尚未生效，或候选程序超时、没有返回可解析版本时，继续检查后续位置，不影响其它能力。再查该账号的 `$HOME/Library/Caches/ms-playwright`、项目账号 `PATH` 中的 `chromium`、`chromium-browser`、`google-chrome`，最后才查系统的 `/Applications/Google Chrome.app`（C-933）。系统 Google Chrome 只从它的 `Info.plist` 读版本，检查时不启动它：它在 macOS 上每次启动都会把整个 App（约 1.5 GB）复制到账号临时目录，被强制结束时副本留下。所以 Mac 上请用 `npx playwright install chromium-headless-shell`（或 `chromium`）为专用账号装 Playwright 自带浏览器，截图脚本（`apps/web/test-support/chromium.mjs`）也会优先用它。

`browser.webkit`（C-1066）只查该账号的 `$HOME/Library/Caches/ms-playwright`（Linux 为 `$HOME/.cache/ms-playwright`）里的 `webkit-<修订号>/pw_run.sh`，从新到旧，每个都像 Playwright 一样经检查管道启动无头 WebKit，要求它回应并能建出页面，版本记为通过的修订号。只读到文件或版本号不算：经 worker 密钥 SSH 登录、没有图形会话的项目账号里，WebKit 会启动但一直不回应（Chromium 不受影响），这时 `machine show` 不登记 `browser.webkit`，`capability_failures` 里带“已找到 WebKit，但按 Agent 的启动方式启动后没有响应”，声明需要它的工作项不会派到这台机器×项目。检查与 Agent 会话走同一个 worker SSH 入口，不在管理员或 sudo 上下文里测；要在 Mac 上用 WebKit，需让该项目账号保持图形登录并在图形会话里起会话（如 sensen 的 gui-run 做法），再复查。

本机采用 `agent-ssh` 时以本机 Agent 账号检查，远程以项目 worker 账号检查；只有 Run 本身采用 `local` 模式才用当前运行账号。未验证浏览器时，`health.capability_failures` 只列出能确认尝试过的范围（配置键、命令名和账号缓存），不会回显私有目录或命令报错。`search_incomplete: true` 表示未能完成或确认本次检查，可再运行 `machine check`。若机器健康检查本身失败，先处理 `health.blockers`，能力探测此时尚未执行。

#### 从 Data 卷旧路径原地迁移（现有 Mac）

1. **控制主机停派发。** `cardigan machine drain worker-a --project example`，等旧 Assignment、Run、终端、清理和 Git 操作全部结束；不能确认退出就停在这里。关闭此绑定的远程启动，备份私有向导 YAML 和正式配置。用旧 HOME/session 正常停止空闲的 hc 核心（见第 4 节）；不删除锁、仓库、工作树或上次失败的 `.clone-*`。如仍有旧路径绑定的工作树，先按原流程收尾，不手改 Git 注册记录。
2. **唯一需 Mac 管理员用 sudo 完成的一项：同步账号、标记、安装配置和 helper。** 在一次维护窗口内，按实际账号、组和目录替换下例。先核对两种拼法的 HOME 和工作根各自是同一目录（`test "$old" -ef "$new"`），从新路径运行 `/bin/pwd -P` 应原样返回；备份下面的原值、root 所有的文件和旧 helper 到受保护目录。任何不符均停止，不搬目录或递归改权限。
   - 已是规范路径的值跳过不改。用 `sudo dscl . -change /Users/cg_example NFSHomeDirectory /System/Volumes/Data/Users/cg_example /Users/cg_example` 更换已有值。`sudoedit /Library/Cardigan/worker.json /Users/cardigan-workers/example/.cardigan-worker`：前者只改 `root`，后者只改 `home`，分别使用第 2 节的 `/Users/...` 值；`mount`、`volume`、项目、UID 及 HOME 内的 `.cardigan-project` 不变，保留原文件属主/权限。
   - 确认 `/opt/cardigan/deploy` 是与控制主机同版本的受保护发行文件。核对现有文件为预期受保护的普通文件后，执行 `sudo install -o root -g cg_example -m 0750 /opt/cardigan/deploy/worker-primitives.py /Users/cardigan-workers/example/libexec/worker-primitives.py`；另两个 helper 若与该发行不一致，按第 3 节同步。最后执行第 2 节安装器的 `--check`；不要依赖 `--apply` 覆盖旧 helper，它会拒绝内容冲突。
3. **控制主机同步绑定。** 在向导 YAML 中改 `home`、`launchd.hc_path`、项目 `root`、`path` 中的账号 bin、`file_helper` 和 `git_helper`；在 `runtime-workers.yaml` 同步该项目对应字段，其它机器/项目和容量不动。若有独立的路径采样清单，也把目录及 `common_dir` 改为规范路径，保留真实 `mount` 和 `volume`。重载配置；若本地 hc 登记仍指向旧入口，按第 4 节在无活跃引用后移除旧 alias 再检查，不改绑旧 Run。
4. **验证后再试派。** 按第 5 节用新摘要确认 `worker resume` 并跑 `cardigan worker check --project example --machine worker-a`、`cardigan machine check worker-a --project example`。目录或 helper 阻塞时保持停派，回查 `pwd -P`、保护权限及发行版本；回退须成组还原备份，不混用两套配置。停派期间预期仍提示机器未就绪或不允许启动。目录、helper 等检查通过后，按既有门禁仅为试点恢复显式绑定，由张良用 C-472 记录服务端首发收到基线、建立工作树及 Run 的证据。检查绿灯不等于实机派发通过，不据此开放自动分流。

### 5a. 用 Workbench 向导接入

不想在终端里逐条运行时，可以在 Workbench 的“设置 → 机器”点“添加 worker”。它和第 5 节的 `worker add/resume` 用同一个接入引擎和同一套私有文件，只限当前所有者的人类登录会话；Agent Token 和其它成员不能调用。

1. **准备。** 先完成第 1 节的密钥和主机指纹，以及第 4 节的核心所有权和资源配置：向导使用控制主机配置目录中已有的 `worker-key` 与 `worker-known-hosts`，页面不上传、不显示密钥。
2. **填写并预览。** 抽屉顶部的步骤条显示整个流程（填写 → 预览确认 → 9 项检查 → 目标机命令 → 开启远程派发）和当前所在步骤；每个字段下方写明含义和数据来源，UID/GID 下给出在目标机查已占用编号的命令。SSH 端口预填 22，专用账号按项目名推荐 `cg_<项目>`，MCP 地址预填控制主机已接入 worker 使用的地址；还没有时，取控制主机显式配置且符合远程 worker 要求的 `CARDIGAN_MCP_URL`，再没有才按经 Tailscale Serve 打开的 Workbench 地址推断；预填值都可修改，填错的字段在旁边提示原因。填机器编号、名称、系统（macOS，架构固定 arm64）、主机地址、SSH 端口（默认 22）、专用账号（`cg_` 开头）、UID/GID（≥ 501）和 MCP 地址，点“预览配置”。页面列出将写入 `worker-<机器>-<项目>.yaml` 的字段差异；地址、路径、账号等私有值显示为“已隐藏”。预览 15 分钟内有效。
3. **确认写入。** 只有点“确认写入配置”才写文件：保留原字节的 0600 备份并原子替换；文件已被他人改动或身份冲突时拒绝，不猜测覆盖。
4. **检查九步。** 点“开始检查”，页面依次显示配置核对、1 登记 → 2 草稿 → 3 SSH → 4 账号 → 5 目录 → 6 工具 → 7 helper → 8 资源 → 9 MCP、能力刷新的状态和耗时。失败的步骤原位显示原因码和修复建议。
5. **人工命令与复查。** “目标机命令”列出建账号、目录、工具和 helper 的命令，可逐条“复制”，由 Mac 管理员按第 2～3 节核对后在 Mac 上执行；工具一步需先在现场安装并验证签名 App。检查停在 SSH（首次接入时专用账号还没建好，SSH 会先失败）、账号、目录、工具或 helper 这几步时，页面每 15 秒自动复查一次（同一步最多 20 次），管理员执行完命令后会自动进入下一步；自动复查只接着本页看到的那次失败，其它页面已经继续或通过时只重新读取进度，不另起检查；自动复查停止后或停在其它步骤时，点“继续检查”。已通过的步骤不重做；全部通过后可随时“复查”。
6. **离开与续办。** 关闭抽屉或离开页面不会丢进度，页面会提示可稍后继续；回来后点“继续添加 worker”，从当前步骤接着做。向导会话在同一 Web 进程中保留 24 小时；服务重启或超时后需重新填写和预览。
7. **远程派发单独确认。** 检查通过后远程派发仍为关闭。确需开启时，在“需谨慎”分组点“预览开启”，核对 `runtime-workers.yaml` 中只增加该绑定且 `allow_remote_launch` 由 false 改为 true，勾选确认后点“开启远程派发”；服务端会再次核验检查结果和登记。可以不开启，直接点“完成”。

页面上的“机器”详情还可以对单台机器“立即检查”（进行中按钮显示“检查中…”，不能重复启动，结束后刷新列表和详情）、“排空/恢复”（点击即提交，不重启或移动运行中的任务），并在“资源上限”里即时保存 Agent 并发上限（原“并发与容量”入口跳到这里）。这些操作与向导一样只对人类登录会话显示，由服务端按当前所有者授权。

### 6. 常见阻塞与现场跟进

| 原因码 | 处理 |
|---|---|
| `worker_macos_arm64_required` | Intel Mac 不支持；不要用 Rosetta |
| `worker_launchd_config_invalid` | 核对 launchd label、hc_path 和显式 Homebrew PATH |
| `worker_macos_socket_path_too_long` | 缩短绑定 session 并重新确认配置；按实际 HOME 核对 socket 与 holder 均不超过 103 字节 |
| `worker_session_taken` | `worker add` 生成的会话名与同机已有绑定或草案相同；核对同机各项目的 `session`，两个项目不能共用，已有绑定不自动改名 |
| `worker_account_blocked` / `worker_directories_blocked` | 核对目录服务、实际 UID/GID/组、sudo 拒绝、父链/ACL 和安装布局 |
| `worker_tools_blocked` / `worker_macos_app_setup_required` | 核对原生二进制、固定版本签名 App、链接和现场许可 |
| `worker_resources_blocked` / `worker_macos_core_owner_or_capacity_required` | 核对显式 Run 容量、重载状态与旧 LaunchDaemon 已卸载且 plist 已归档 |
| `worker_mcp_blocked` / `worker_macos_local_network_required` | 核对 HTTPS/TLS、tailnet、现场局域网许可和未鉴权拒绝 |
| `worker_harness_missing` | 本项目员工的启动配置要用的 harness（`claude`、`codex`、`pi`）在该 worker 账号上读不到版本。输出写明缺哪个、哪个启动配置和角色要用；把它装进该账号 PATH 里的目录，或照同机已有账号在 `~/.local/bin` 放 root 持有的链接（已配对机器重跑设备命令即可），再重跑同一条命令。项目不用的 harness 缺失不影响通过 |
| `worker_config_changed` / `worker_config_confirmation_invalid` | 核对后使用错误提示中的当前摘要确认命令；旧记录保留，重跑全部检查 |
| `worker_config_conflict` | 核对物理身份、其它项目或已应用配置冲突；确认参数不能绕过，也不改绑活跃 Assignment |

本卡自动测试均为合成夹具，**未现场验证 Mac**。合并后由 human_action 跟进：专用账号安装/许可、无桌面登录及锁屏/重启后的核心、add/check/resume、空 Run、真实开发 commit/回传/同 SHA 预检、失联后准确退出证明。现场结果分别记录；未知退出保留占用，不建第二个 Run，不把本向导当作接管授权。

Godot 项目可在私有任务流程中用 `deploy/godot-import.py` 替代**新可写工作区的第一次** `godot --headless --import`。不在机器登记或普通 worktree 检出时自动运行。预热、只读包发布、损坏回退和计时口径见 [C-498](plans/C-498.md)。

### 6a. 经跳板连接（可选）

worker 与控制主机直连很慢时（例如跨境 tailnet 走 UDP 只有 0.2～0.5 MB/s），可以让控制主机经一台中转机连 worker：控制主机先 SSH 到中转机，再由中转机把连接转发到 worker 的 SSH 端口。**所有**控制主机到 worker 的 SSH（启动和 hc 连接、Git 传输、文件 helper、helper 升级、worker check、机器检查等）都走这条路，没有例外。中转机只转发加密后的 SSH 字节流，看不到 worker 会话的内容；worker 自己的主机公钥照旧钉死在 `worker-known-hosts`，中转机的主机公钥另外钉死，任何一个不符都拒绝连接。

**中转机（管理员，要 sudo）。** 新建一个只用来转发的专用账号（示例 `cardigan-relay`），不给登录 shell。它的 `~/.ssh/authorized_keys` 只放控制主机的跳板公钥一行，并限制只能转发到这台 worker 的 SSH 端口：

```text
restrict,port-forwarding,permitopen="<worker 地址>:22",command="/bin/false" ssh-ed25519 <控制主机 worker-jump-key.pub 的内容>
```

`<worker 地址>` 必须与下面配置里 `host` 写的**字面值**完全一致（sshd 按请求里的主机名比对，不解析后再比）。中转机 `sshd_config` 对该账号至少允许本地转发，例如：

```text
Match User cardigan-relay
    AllowTcpForwarding local
    PermitTTY no
    X11Forwarding no
    AllowAgentForwarding no
    ForceCommand /bin/false
```

一个中转机可以服务多台 worker：每台 worker 在 `authorized_keys` 里多加一个 `permitopen="…"`，或每台用单独的账号和密钥。

**控制主机（不要 sudo）。** 另建一把跳板专用密钥，不复用 `worker-key`：

```sh
umask 077
ssh-keygen -t ed25519 -N '' -f "$CARDIGAN_CONFIG_DIR/worker-jump-key"
```

通过可信渠道从中转机控制台取得 `/etc/ssh/ssh_host_ed25519_key.pub` 并核对指纹，写入私有 `worker-jump-known-hosts`（0600），一行 `worker-a-jump ssh-ed25519 <公钥>`；开头是下面的 `host_key_alias`。不要用 `ssh-keyscan` 的输出代替。

在机器条目里加 `jump`，`host` 改填**中转机能连到的** worker 地址（例如 worker 的 tailnet 名或 100.x 地址），`port` 是 worker 的 SSH 端口：

```yaml
runtime:
  version: 1
  machines:
    - id: worker-a
      host: worker-a.example.ts.net # 由中转机解析和连接
      port: 22
      identity_file: /absolute/private/worker-key
      known_hosts_file: /absolute/private/worker-known-hosts
      host_key_alias: worker-a
      jump:
        host: relay.example.ts.net
        port: 22
        user: cardigan-relay
        identity_file: /absolute/private/worker-jump-key
        known_hosts_file: /absolute/private/worker-jump-known-hosts
        host_key_alias: worker-a-jump
      projects:
        # 与直连时相同
```

规则：`jump` 六项都必填；跳板密钥不能与 worker 密钥或任何 known_hosts 是同一个文件，`host_key_alias` 不能与 worker 的相同；`local` 机器不能配跳板；跳板文件同样必须是控制主机账号所有、权限 0600 的普通文件，不能放在 worker 工作根下。不配 `jump` 时一切照旧。Workbench 的“添加 worker”向导填了“跳板地址（可选）”后会多出“跳板端口”和“跳板账号”，草案里的密钥文件固定为配置目录下的 `worker-jump-key` 和 `worker-jump-known-hosts`，别名固定为 `<机器编号>-jump`。

**已登记过的机器改走跳板。** hc 里登记的连接入口会变，旧 alias 会故意报 `invalid_launch`（“already points to another SSH endpoint”），不会自动覆盖。按[从旧 LaunchDaemon 迁移](#从旧-launchdaemon-迁移张良现场执行)里的同一步骤：确认该 alias 没有活跃引用后执行 `hc machine rm <alias>`，重载控制主机配置，再执行 `cardigan machine check worker-a --project example` 由新入口登记。

**worker 回连控制主机（MCP、附件）。** 默认这一路不经跳板：`mcp_url` 填控制主机自己的 `https://<控制主机>.<tailnet>.ts.net/mcp`，TLS 在控制主机终止，中转机经手不到明文。直连太慢时改用下面的 SSH 反向转发。不要为了速度把 `mcp_url` 改成在中转机上终止 TLS 的地址——那样中转机能看到 MCP 明文和 Token。

**MCP 和附件经 SSH 反向转发（可选，需要跳板）。** 控制主机为这个项目绑定常驻一条 SSH 会话（经同一跳板、同样钉死两端主机公钥），只带一个反向转发：worker 本机 `127.0.0.1:<端口>` → 控制主机自己的 HTTPS（默认 `<控制主机名>:443`）。worker 上把控制主机名映射到 `127.0.0.1`，Agent 仍按控制主机名连接、校验控制主机的证书，TLS 在控制主机终止；中转机和 SSH 通道只经手加密字节。同机其它账号即使在隧道断开时抢先占了这个端口，也拿不出控制主机名的合法证书，MCP 客户端在发送 Token 前就会拒绝（`mcp_tls_failed`）。不提供回环明文 HTTP 的做法。

1. worker（管理员，要 sudo）：项目专用账号的 `authorized_keys` 那一行在 `restrict` 后加上反向转发许可，只允许监听这一个回环端口（每个项目绑定用不同端口，≥1024）：

   ```text
   restrict,port-forwarding,permitlisten="127.0.0.1:18443" ssh-ed25519 <控制主机 worker-key.pub 的内容>
   ```

   worker 的 `sshd_config` 不能对该账号设 `AllowTcpForwarding no` 或 `local`（默认 `yes` 即可）。
2. worker（管理员，要 sudo）：`/etc/hosts` 加一行 `127.0.0.1 <控制主机>.<tailnet>.ts.net`，只映射 IPv4 回环，不要再加 `::1`。改完执行 `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder`。映射对整台机器生效：这台 worker 上所有项目的 `mcp_url` 都要改走各自的隧道端口。
3. 控制主机：该项目绑定的 `mcp_url` 写控制主机名加隧道端口，并加 `mcp_tunnel`：

   ```yaml
         mcp_url: https://control.example.ts.net:18443/mcp
         mcp_tunnel: {}           # 可选 target_host（默认取 mcp_url 的主机名）、target_port（默认 443）
   ```

   `mcp_tunnel` 只能用在配了 `jump` 的机器上；`mcp_url` 必须写明端口（≥1024），同一台机器上的绑定端口不能重复。控制主机按 `target_host:target_port` 连自己的 Tailscale Serve。重载配置后，后台进程几秒内建立隧道，状态写在数据目录的 `mcp-tunnels.json`（仅控制主机账号可读写）。
4. 执行 `cardigan machine check worker-a --project example`：就绪巡检多一项“回连隧道”。

隧道断开时自动重连（1 秒起，加倍到最多 60 秒）。重连期间这台机器的 MCP 地址没有人监听，机器检查报 `mcp_tunnel_down` 并暂停派发；不会改走直连、明文或中转机。“回连隧道”一项的原因码：

| 原因码 | 含义 | 处理 |
|---|---|---|
| `tunnel_forward_failed` | worker 拒绝反向转发，或回环端口已被占用 | 核对 `authorized_keys` 的 `permitlisten` 与 `mcp_url` 端口一致、sshd 允许转发；`lsof -nP -iTCP:<端口> -sTCP:LISTEN` 查看谁占了端口 |
| `tunnel_connect_failed` | 连不上 worker 的 SSH | 看同一次机器检查的跳板原因码或 `worker_unreachable` |
| `tunnel_dropped` | 已连通的隧道断开 | 一般是网络抖动，自动重连；反复出现时查跳板和链路 |
| `tunnel_failed` | 其它错误 | 在控制主机手工执行同样的 ssh 命令查看详细输出 |

“回连隧道已连通，但 worker 上控制主机名没有指向本机回环”表示第 2 步没生效，MCP 仍在直连。

**排障。** 经跳板时机器检查不再笼统报 `worker_unreachable`，而是先单独探测跳板这一段，给出跳板专属的原因码：

| 原因码 | 含义 | 处理 |
|---|---|---|
| `jump_unreachable` | 连不上中转机（拒绝、超时、解析失败） | 核对 `jump.host`/`jump.port`、中转机 sshd 与防火墙 |
| `jump_auth_failed` | 中转机拒绝专用账号或密钥 | 核对 `jump.user`、`worker-jump-key` 与中转机 `authorized_keys` |
| `jump_host_key_mismatch` | 中转机主机公钥与 `worker-jump-known-hosts` 不符 | 经可信渠道重新核对中转机公钥；不要关闭 StrictHostKeyChecking |
| `jump_forward_denied` | 中转机不允许转发到这个地址 | `permitopen` 与配置 `host:port` 字面值不一致，或 sshd 没开 `AllowTcpForwarding` |
| `jump_target_unreachable` | 中转机连不到 worker 的 SSH 端口 | 中转机到 worker 的网络、worker 的 sshd |
| `jump_failed` | 其它跳板错误 | 在控制主机手工执行同样的 ssh 命令查看详细输出 |

跳板这一段正常、而 worker 自己的主机公钥、账号或 sshd 出问题时，仍报 `worker_unreachable`。就绪巡检多一项“跳板”（显示经跳板到 worker 的建连毫秒数），“到控制主机的链路”一项同时给出下行、上行吞吐、SSH 会话往返和到 MCP 的往返；任一方向低于阈值（`machine-readiness.yaml` 的 `network.min_throughput_mb_s`）或往返超过 `network.max_rtt_ms` 时告警“链路慢”。指标里分别是 `throughput_bytes_per_s`、`upload_bytes_per_s`、`ssh_rtt_ms`、`jump_connect_ms` 和 `rtt_ms`。

**跨洋机器的链路阈值。** 跨洋线路（例如经美西跳板的 Mac）吞吐会在较大范围内来回波动，持续时间常超过半小时，全局阈值（默认 2 MB/s、500 ms）会让它隔一阵就开一条“链路慢”待办，而实际任务并不受影响。这类机器在 `machine-readiness.yaml` 里单独写 `machines.<机器编号>.network`，只填要改的项，没写的项沿用全局 `network`：

```yaml
version: 1
network:                       # 全局，其它机器照旧
  min_throughput_mb_s: 2
  max_rtt_ms: 500
machines:
  mac-mini-2:                  # runtime-workers.yaml 里的机器编号
    network:
      min_throughput_mb_s: 1   # 低于这台机器正常波动的下沿
```

建议：

- 先看这台机器近几天就绪巡检记录的 `throughput_bytes_per_s` 和 `upload_bytes_per_s`，把 `min_throughput_mb_s` 设在**正常波动的最低值以下**（例如 1.2～4.9 MB/s 的线路设 1）。阈值只用来发现真的断流或严重变慢，不要设在波动中间。
- `max_rtt_ms` 一般不用改：跨洋 SSH 往返 160～240 ms，仍低于默认 500 ms；只有往返常年超过 400 ms 时，再设为常见值的 1.5～2 倍。
- `payload_mib` 保持默认 4。改小测得更快但更不准；设 0 会关掉吞吐测速，链路真的慢了也发现不了。
- 改完重载不需要重启，下一次巡检生效。文件任何一处写错（键名、数值范围、机器编号格式），整份都不生效，继续按上一次有效的内容检查，并报“就绪巡检配置无效，整份未生效，已按上次有效配置检查”；控制主机启动后从未读到有效内容时按默认值检查。删掉文件即回到默认值。

#### 可选：为已登记的 Mac 接入受限 helper 升级

旧安装器只可用向导维护唯一且能核实的 `worker.json`。出现命名配置时先核验并更新安装器，不要手改命令指向旧绑定。人工升级复用已匹配的共享发行目录；不同版本只作原子交换，不支持则停止。若有中断留下的备份或暂存目录，保留现场，按 `docs/plans/C-551.md` 核对。

**每个新项目分别接入。** 下例针对命名配置。先在控制主机 prepare，再在 worker 安装专属零参数入口及公钥，核对指纹和唯一 sudo 规则后才 activate。不要用某个项目的接入材料替另一个项目授权。已有 `worker.json` 的旧接入不用重跑、不迁移密钥；若该旧绑定尚未接入，两端沿用无 `--project-config`、无 `--project` 的旧命令，账号为 `cardigan_updater`，入口和备份仍在 `/opt/cardigan-helper-upgrade`。旧版 bootstrap 不会自动更新。

默认仍是人工升级。仅管理员在维护窗口、没有活跃使用时接入；先核对本机是已登记的 Apple Silicon worker，`/Library/Cardigan/worker-example.json` 指向正确项目，三个 helper 均在其 `libexec`，并核对接入包来自已部署的已审发行版。不得从项目工作树或临时上传目录 sudo 运行。控制主机用 server 账号，在该发行版根目录执行（用实际项目、机器替换示例）：

```sh
sh deploy/enroll-helper-controller.sh prepare example worker-a --project-config
```

Mac 管理员使用本次新建、受 root 保护的发行目录（不更新或使用旧 `/opt/cardigan/deploy`）。`BUNDLE` 为管理员收到的包，`EXPECTED` 为经独立通道核对的整包 SHA-256；包内保留 `deploy/` 层级。先执行：

```sh
KIT=$(sudo mktemp -d /opt/cardigan-enroll.XXXXXXXX) &&
  sudo install -m 0400 "$BUNDLE" "$KIT/release.tar" &&
  got=$(sudo shasum -a 256 "$KIT/release.tar") && [ "${got%% *}" = "$EXPECTED" ] &&
  sudo tar --no-same-owner -xf "$KIT/release.tar" -C "$KIT"
```

macOS 的 tar 以 root 运行时同样沿用归档所有者和权限位；`--no-same-owner` 与打包要求的原因见 [Linux 受限接入](linux-worker.md#可选一次接入之后由后台升级-helper) 第 2 步。同机两个项目的一次性接入与撤权顺序见 [C-594](plans/C-594.md)。

任一步失败即停；使用同一 `KIT`，不从历史目录挑选脚本。Mac 管理员运行下面第一条，粘贴 prepare 输出的 SSH 公钥和 PEM 公钥两段，以 Ctrl-D 结束；对照控制主机终端核实两个指纹。脚本创建无密码凭据的隐藏系统账号及独占组，不开启图形登录、不加入 admin、wheel 或 worker 组；HOME、公钥和入口由 root 持有。确认本机 SSH 策略只允许此受限公钥，没有其它登录入口。sudo 授权只应有一个固定的无参数命令；脚本拒绝已有账号、文件或已有 sudo 授权。异常时不要强行覆盖或激活。

```sh
sudo /bin/sh "${KIT:?}/deploy/enroll-helper-worker.sh" --project example
tag=$(/usr/bin/python3 -IB -c 'import hashlib; print(hashlib.sha256(b"example").hexdigest()[:20])')
sudo -n -l -U "cgu_$tag"
```

两端校验一致后，回到控制主机发行版根目录：

```sh
sh deploy/enroll-helper-controller.sh activate example worker-a --project-config
cardigan worker check --project example --machine worker-a
cardigan machine check worker-a --project example
```

若先前 helper 落后，激活后等待下一轮后台巡检再做双检查。密钥仅存控制主机私有配置；启动布局、launchd 和调度开关不变。Mac 入口单独固定 Darwin 和系统 Python（需要可用的 `/usr/bin/python3` 及 `/usr/bin/openssl`），使用 root 安装的检查器，不从 Homebrew、worker HOME 或上传的包加载检查代码。逐文件原子替换及备份、失败后的人工恢复和撤销方式与 [Linux 受限接入](linux-worker.md#可选一次接入之后由后台升级-helper) 相同。不要用一次接入替代 macOS 现场隔离验证。

`machine check` 返回 `invalid_launch` 时，查看同一份 `health.blockers` 里的原因：`target_mismatch` 表示登记与执行目标不匹配，`target_changed` 表示检查期间绑定发生了变化，`worker_configuration_incomplete` 表示缺少远程启动配置。原因不包含账号路径或 SSH 原始输出；只有 `target_invalid` 时没有更具体的可公开原因。

改同一绑定的 `path` 或工具环境后，可运行 `cardigan worker apply-config --project <项目> --machine <机器>`。命令等待旧 Run 排空，然后按顺序执行 worker 和机器检查；不会启用派发或解除已有停派。控制主机的日常巡检会重新检查绑定，新启动也须通过实时检查。旧会话按原环境核对；撤权、删绑、更换账号、SSH 信任目标或绑定代次立即拒绝旧通道。主机没有记录旧环境时不猜测。

失联宽限结束时，主机比对原进程的启动回执。缺回执、身份无法核实或 helper 配置错误不是退出证据。失联待办支持 `human-action done --conclusion exited|false_alarm|unconfirmed`：误报保留原 Run 和资格；无法确认只记录结果，待办保持未结。主机重新核实同一进程存活时自动撤销待办。

已结算且指派已释放的原进程不再交给人结束。系统核实精确归属和稳定句柄后，在中心库 `refs/cardigan/backups/orphans/<指派>/<启动代次>` 保存工作树（含未忽略的新文件），第一父提交是原 HEAD，第二父提交保存暂存树。两次备份相同不代表还能安全停止。只对存储侧已原地封存至进程退出的专用 Linux 工作区，在核实内核写保护和中心备份后发一次 TERM；普通可写目录只观察，不发强制信号。旧 helper、不支持 pidfd 的机器（含 macOS）、子模块或无法核实的工作区都保留进程并记录原因。已发信号但未证实退出时只观察，不重复终止。
