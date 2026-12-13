# ADR 0013：多成员账户（身份、角色、项目授权、审计、邀请和停用）

- 状态：设计待审（C-985，代码审核 + 独立复核（权限））；实现按 [docs/plans/C-976.md](../plans/C-976.md) 拆成 C-986 ～ C-990
- 依据：需求卡 C-976；C-976#2 的 8 个问题全部按推荐默认（C-976#3 拆解方案第 1 版，C-976#10 确认）
- 日期：2026-12-13
- 取代：开发方案 §4.3 Member（V11a）“只支持唯一 owner”、§8.1 “单密码登录”、§8.7 “不做：多用户权限”、§14 V11a 行、§15 D13 中关于单人的部分（清单见计划 §6，由张良在里程碑收尾同步）

## 1. 背景

现在的 Cardigan 是单人系统：

- Workbench 只有一把密码（`web_credential` 单行，`packages/store/src/web-auth.ts`），登录后会话补上唯一在职 owner 的成员编号；
- 领域里的 `Actor` 只有 `{ kind: "human" | "system", project_id }`（`packages/domain/src/entities.ts:144`），`Author` / `Decider` 的 `"human"` 只表示“是人”；
- 全部权限判断只区分“是不是人”（约 180 处 `kind === "human"`，清单见计划附录）；
- 人登录后能看全部项目；飞书只绑唯一 owner。

C-976 要加多个真实用户：管理员邀请别人、给他们分角色和项目；只给能进 tailnet 的人用。

## 2. 八个问题的答案（全部采用 C-976#2 推荐默认）

| # | 问题 | 采用的答案 | 本 ADR 对应章节 |
|---|---|---|---|
| 1 | 登录方式 | 每人账号加密码；管理员在 Workbench 生成一次性邀请链接，对方在 tailnet 里打开、自己设登录名和密码。网络入口不变，仍只经 Tailscale Serve；不用 Tailscale 身份免密登录 | §4、§9.2 |
| 2 | 角色 | 三种：管理员（只有所有者，全部权限，含管理成员）；成员（被授权项目里能看、评论、提需求卡、处理一般拍板和待办）；观察者（只读） | §3 |
| 3 | 高风险五类谁能拍 | 仍只有管理员；成员看得到、点不了 | §7 |
| 4 | 能看哪些项目 | 按项目授权：只看得到被授权的项目，未授权项目在列表里不出现、直接访问无权限；管理员看全部 | §6 |
| 5 | Needs You 与飞书 | Workbench Needs You 按授权给成员看一般事项；飞书私聊第一期仍只推管理员，成员各自绑定放到最后一张子卡（C-990） | §8 |
| 6 | “谁做的”怎么记 | 上线起新操作记到具体成员（名字、头像）；旧记录统一归“所有者”显示，不回改 | §5 |
| 7 | 停用 | 立即注销其全部会话；他手上未结事项自动转回管理员 | §4.5 |
| 8 | 对方怎么进 tailnet | 所有者在 Tailscale 后台邀请对方（或共享这台控制主机），访问规则只放行对方设备访问 Workbench 端口；张良到时给编号步骤 | §9.4 |

## 3. 成员模型

### 3.1 全局角色

`Member.role` 从 `owner | approver | observer`（`approver` 从未允许落库）改为：

| 存储值 | 界面名 | 含义 |
|---|---|---|
| `owner` | 管理员（所有者） | 全部权限，不受项目授权限制；唯一能管理成员、员工、角色、机器、部署、偏好、高风险五类 |
| `member` | 成员 | 只在被授权项目里：读、评论、建需求卡、处理一般拍板和待办 |
| `observer` | 观察者 | 只在被授权项目里只读 |

- 保留不变量“**恰好一个在职管理员**”：现有唯一索引 `members_active_owner` 和两个触发器继续生效；不能新建第二个 owner、不能停用或降级唯一在职 owner。
- 本期不做“转让管理员”。以后需要时用一条命令在同一事务里把旧 owner 降为 member、新成员升为 owner。
- `members.role` 的 CHECK 约束要改（SQLite 不能改 CHECK，迁移重建表并保留数据与触发器）；`approver` 不再出现。

### 3.2 项目授权（成员 × 项目 × 角色）

新表 `member_project_grants(member_id, project_id, role, granted_at, granted_by)`，主键 `(member_id, project_id)`：

- `role ∈ {member, observer}`，且不高于全局角色：全局 observer 只能拿到 observer 授权；全局 member 可以在某个项目被降为 observer。
- owner 不需要授权行，隐式拥有全部项目（包括以后新建的）。
- 项目内有效角色 = owner ? `owner` : 授权行的 role；没有授权行 = 无权访问该项目。
- 授权变更写全局事件 `member_grants_changed`（前后值、操作者），只有 owner 能改。

### 3.3 人类 Actor

```ts
type HumanActor = {
  readonly kind: "human";
  readonly project_id: ProjectId;
  readonly member_id: MemberId;
  /** 本项目内有效角色：owner | member | observer，由认证层算出 */
  readonly project_role: "owner" | "member" | "observer";
  readonly via: "web" | "cli" | "feishu";
};
```

- 和现在一样“由认证构造，不来自命令参数”。Web 由会话构造，CLI 由本机无 Token 操作者构造（=管理员，见 §9.3），飞书由绑定构造。
- **在写事务内构造**：认证层在命令所在的同一个 SQLite 事务里重读成员状态、角色和授权，再构造 Actor 交给领域。这样停用、降级、撤销授权与并发命令之间没有“先查后用”的窗口。
- 全局命令（成员、员工、共享文件库等）的 `GlobalActor` 同样带 `member_id` 和全局 `role`。
- 历史事件里存的 actor 没有 `member_id`：读取时视为“迁移前的所有者”（§5.2），只用于显示和“这条授权审计来自管理员”的判断。

## 4. 逐人登录

### 4.1 账号与密码

- 新增 `Member.login`（登录名）：3 ～ 32 位，小写字母、数字、`.`、`_`、`-`，全局唯一，比较前转小写。
- 新表 `member_credentials(member_id PK, password_hash, updated_at)`，沿用现有 scrypt 格式和最短 12 位规则；旧 `web_credential` 单行复制给现有 owner；旧表不再读写，本期保留不删（便于在发出第一个邀请前回滚，见计划 §3）。
- 现有 owner 迁移后登录名为 `owner`，可用 `cardigan member update --login` 改；**登录接口在不带登录名时按 owner 处理**，所以现在的登录页、浏览器保存的密码和会话都不受影响（C-986 验收“现有所有者无需重设即可登录”）。
- 改密码只注销**本人**的会话（现在是全部会话）。管理员不能看到或设定别人的密码；成员忘记密码时，管理员生成一次性“重设密码链接”（与邀请同一机制，用途不同）。
- `cardigan web set-password` 继续改 owner 的密码；增加 `--member M-n` 时只生成重设链接，不在命令行接收别人的密码。

### 4.2 邀请链接

1. 管理员在 Workbench 成员页（C-989）或 CLI 选择：全局角色、可访问的项目及每个项目的角色、有效期（默认 72 小时，可选 1 ～ 168 小时）。
2. 服务端生成 256 位随机令牌，库里只存 sha256（与会话一样），返回链接 `https://<已配置的 HTTPS 来源>/invite#<令牌>`。令牌放在 `#` 后面：不进服务端访问日志、不随 Referer 外泄；页面用 JSON POST 提交。
3. 链接只显示一次；管理员可撤销未使用的邀请。
4. 对方打开链接、填名字、登录名、密码；服务端在**一个事务**里核对令牌（存在、未过期、未使用、未撤销）、创建成员和授权、把邀请标为已用、签发新会话。并发提交只有一个成功。
5. 邀请接受接口与登录共用限流器（独立的全局计数键）和固定失败延时；失败一律返回同一错误，不区分“过期”“用过”“不存在”。
6. 邀请、撤销、接受、重设都写全局事件（`member_invited` / `invitation_revoked` / `invitation_accepted` / `password_reset_issued`），不含令牌和密码。

### 4.3 会话

- 每个会话固定指向一个成员：新会话 `member_id` 必填；旧的空 `member_id` 会话仍按现有规则补成 owner（已有行为，保证升级不掉线）。
- **每个请求重读**成员状态、角色和授权，不缓存在会话或 Cookie 里；会话只证明“是谁”，不证明“能做什么”。
- 登录成功时：签发全新的随机令牌（从不接受客户端给的会话标识），同时注销请求里带来的旧 Cookie 对应的会话（防会话固定）。
- Cookie 属性不变：HttpOnly、SameSite=Strict、Path=/，经 HTTPS 来源访问时加 Secure；非 GET 请求继续强制 Origin 检查和 JSON Content-Type。
- `/api/me` 返回成员、全局角色和可访问项目列表，供前端隐藏无权的入口（前端隐藏只是方便，权限以服务端为准）。

### 4.4 登录限流

现在经 Tailscale Serve 访问时所有请求都来自回环地址，限流实际是全局的（§8.1 写明“单人使用可以接受”）。多人后改为两层计数：

- 按登录名计数退避（输错只影响这个账号）；
- 全局计数保留，但阈值放宽到按登录名阈值的数倍，作为防暴力猜测的总闸。

不信任 `X-Forwarded-For`，理由见 §9.2。

### 4.5 停用与恢复

停用（只有 owner；不能停用唯一在职 owner）在一个事务里：

1. 成员 `status = inactive`；
2. 注销该成员全部会话；未使用的邀请/重设链接如果是给他的，一并作废；
3. 他名下的未结事项转回管理员（下面列全）；
4. 写 `member_deactivated` 事件，payload 记注销会话数和转回的事项编号。

“他手上的未结事项”在本设计里只有这些（其余 Needs You 事项本来就不属于某一个人，停用后其他有权的人照常能看能处理）：

- 指名给他的拍板和待办（`decider = human:M-n`，见 §5.3）→ 改为指名给管理员，时间线写一条系统说明；
- 他设的合并确认暂缓（snooze）→ 立即到期，回到 Needs You；
- 他的飞书绑定（C-990 之后才会有）→ 解绑；
- 他打开的 SSE 连接 → 服务端主动关闭（会话注销后流也必须断，见 §6.3）。

恢复（`activate`）只恢复账号，不恢复旧会话、不恢复已转走的事项；需要重新登录。

## 5. 身份进入命令和事件

### 5.1 新写入

- `Author` 增加 `human:${MemberId}`：`type Author = "human" | \`human:${MemberId}\` | "system" | \`assignment:${AssignmentId}\``。上线后所有新的人类写入（时间线条目、拍板结果 `resolved_by`、待办发起/结项、附件上传者、暂停设置者等）都写 `human:M-n`。
- 事件的 `actor` 带 `member_id`、`project_role`、`via`（§3.3），作为审计主记录。
- 领域新增 `isHumanAuthor(author)` 与 `humanMemberOf(author)`，现有 76 处 `author === "human"` / `decider === "human"` / `resolved_by === "human"` 比较全部改用它们（清单见计划附录 C），SQL 里按 `'human'` 过滤的 3 处改为 `= 'human' OR LIKE 'human:%'`（附录 D）。

### 5.2 历史记录（不回填）

- 库里已有的 `"human"` 作者和无 `member_id` 的事件**不改写**。
- 迁移时在全局设置里记下当时唯一在职 owner 的编号 `legacy_human_member_id`。读取时 `authorView("human")` 固定解析为这个成员，显示他的名字和头像，身份标签显示“所有者”。这和现在的显示一致（现在是解析为“当前 owner”），只是改为固定到迁移时的 owner，以后即使转让管理员，历史也不会变成别人做的。
- 找不到这个成员时显示“所有者”文字，不显示头像。

### 5.3 Decider

- `Decider` 保留 `"human"`，含义改为“交给人：本项目里有权处理这一类事项的人都可以处理”。具体谁能点由 §7 的分级决定，不在 Decider 里写死。
- 新增 `human:${MemberId}`，表示指名给某个成员：只有该成员和管理员能处理。第一期只有管理员在 Workbench 把事项“转交给某成员”时写入；Agent 的 `request_decision` / `request_human_action` 不新增参数，仍写 `human`。
- 停用成员时，指名给他的事项改指名给管理员（§4.5）。

## 6. 项目授权与读取过滤

### 6.1 规则

- 管理员：全部项目、全部读写。
- 成员 / 观察者：只有授权行里的项目。**不存在的项目和未授权的项目返回同一个 403 `project_forbidden`**（“无权访问该项目”），不泄露未授权项目是否存在。
- 授权在每个请求重查（§4.3）。

### 6.2 接口分级

| 接口 | 新规则 |
|---|---|
| `POST /api/login`、`GET /api/session`、邀请接受 / 重设密码 | 无需会话（限流） |
| `GET /api/me`、`POST /api/logout`、`/api/avatars/*`、发布说明 | 任意在职成员 |
| `GET /api/projects` | 按授权过滤，管理员看全部 |
| `GET /api/refs/resolve` | 只在有授权的项目里解析；未授权项目里的编号返回 `null`（与不存在相同） |
| `/api/projects/:id/*` 读取（卡片、快照、动态、执行视图、检查日志、Needs You、通知、记忆、能力指南、模板、角色读取、`/stream`） | 该项目有授权的任意角色 |
| `/api/projects/:id/*` 写入 | 先过项目授权，再按 §7 命令分级 |
| 角色、偏好、模板、记忆审批、能力指南写入、机器、worker 向导、预订、运行上限 | 仅管理员 |
| `/api/feishu-settings`、`/api/launch-settings`、`/api/me/feishu`、`/api/offsite`、`/api/process-health` | 仅管理员（第一期飞书只绑管理员） |
| `/api/run-mode` | 读：任意在职成员；切换：仅管理员 |
| `/api/shared-files` | 第一期仅管理员（跨项目文件库，按项目授权的成员不应借它看到别的项目的资料）；以后需要再按文件来源项目放开 |
| 员工列表读取（显示名字头像用） | 任意在职成员；增删改仅管理员 |
| 成员管理（邀请、改角色、改授权、停用、恢复） | 仅管理员 |

### 6.3 实时流

`/stream` 在建立连接时检查授权；会话注销、成员停用、授权被撤销时，服务端通过 StreamHub 关闭该成员在该项目上的全部连接。流的内容只来自已授权项目，不跨项目汇总。

### 6.4 领域里的读权限

`CommandDraft.projectAccess()` 和 `getWorkItem` 等现在对人类无条件放行（附录 A 标 R 的行）。改为：人类 Actor 一律由认证层保证 `project_id` 已授权（没有授权就构造不出这个项目的 Actor），领域额外断言 `project_role` 存在；读不区分 owner / member / observer。

## 7. 命令分级与高风险五类

### 7.1 命令分级表（集中、默认拒绝）

在领域新增一张**白名单**表 `humanCommandTier: Record<CommandName, "member" | "observer">`，在 `CommandDraft` 构造时统一检查：

- 表里没有的命令 = **仅管理员**（新命令默认只给管理员，忘了登记也不会放宽）；
- `member`：项目内角色为 member 或 owner 才可执行；
- `observer`：任何有授权的角色都可执行（只有 `mark_notices_read` 这一类“只改自己的已读状态”的命令）。

第一期 `member` 级命令（其余人类可调用的命令都是仅管理员）：

| 命令 | 说明 |
|---|---|
| `post_comment`（含附件） | 评论；但“回填主机待办最终结果”分支仅管理员 |
| `create_card` | 人可开的模板仍受项目偏好限制 |
| `update_card` | 改标题、目标、验收等内容；取消需求卡、设置/清除高危或敏感标记仍仅管理员 |
| `confirm_story_proposal`、需求问题回答（story discussion） | 提需求卡的一部分 |
| `record_decision` | 一般拍板；高风险分流见 §7.2 |
| `complete_human_action`、`cancel_human_action`、`triage_human_action`、`set_human_action_merge_blocking` | 一般待办；高风险分流见 §7.2；`as_operator`、远端退出确认、直接授权主机诊断仍仅管理员 |
| `upload_attachment`（挂到卡、拍板、待办） | |
| `request_delivery_rework` 及其拍板回答 | |
| `request_merge`、一般合并确认、`apply_pre_merge_check`、`apply_merge_classification`、`confirm_source_merge_unrelated`、标记卡完成 | 高风险分流见 §7.2；强行合并、接受外来提交、合并顺序/窗口仍仅管理员 |
| `issue_instruction` | 给工作项下指令 |
| `mark_notices_read`（observer 级） | 已读状态改为按成员分开存 |

明确**仅管理员**的人类操作（举例，完整见计划附录 A 的 A 类）：成员、员工、角色、模板、偏好（含 `auto_merge`、`high_risk_paths`、类别授权）、运行模式、运行上限、容量、机器、预订、设备、部署、host_ops、常驻 PM 暂停/重开、指派/释放/替换/停止 Assignment、取消工作项、改依赖、流程版本升级、取代卡、敏感/高危标记、记忆审批、提炼、共享文件删除、重跑合并检查。

### 7.2 高风险五类：只认管理员

一个拍板、待办或合并确认属于“管理员专属”，当且仅当领域函数 `adminOnlyReason(state, item)` 返回非空，条件任一成立：

1. `category ∈ {spending, account, credential, data_deletion, publish}`（现有 `highRiskCategories`，覆盖“花钱、凭据和账号、删除真实数据、对外发布”）；
2. 所属卡或任一受影响卡被人标为敏感（`sensitive`）；
3. 拍板带 `owner_required`（C-753 声明只能所有者拍）；
4. 待办带凭据或外部账号前置（`prerequisite = credential | external_account`）；
5. 合并确认所属卡命中“默认交人”的五类（复用现有合并分类）。

附录 A 里标 H 的位置都改为：`adminOnlyReason` 非空时只认 `project_role === "owner"`，否则按 member 级处理。

**以人的话作依据的地方同样分级。** 现在有多处把“人的原话/人的拍板”当作授权依据（PM Office 代记拍板 `pm_office_chat`、C-753 owner_required 的依据、范围变化返工依据、角色正文改动依据、类别授权审计、auto_merge 开启审计等）。新规则：凡是用来授权管理员专属事项的“人的话/人的事件”，只认管理员（`member_id` 为管理员，或迁移前的历史 human）。具体到 PM Office 代记：代记必须带来源条目（触发它的人类评论或飞书消息），`resolved_by` 取来源条目的作者；该拍板管理员专属时，来源作者必须是管理员。这样成员不能通过“@PM 帮我拍一下花钱”借 Agent 越权。

### 7.3 Agent 不受影响

Agent 的 Token、工具白名单、`decider` 写法都不变；Agent 没有任何工具能指定或冒充人类成员（`resolved_by`、`member_id` 都由服务端从认证结果填）。

## 8. Needs You 与提醒

- Needs You 仍按项目计算；服务端对每条事项加 `actionable: boolean` 和 `admin_only_reason`：
  - 管理员：全部可操作；
  - 成员：一般事项可操作；管理员专属的显示但按钮禁用，悬停提示原因（不加说明小字）；
  - 观察者：可以打开 Needs You 看，全部不可操作；不显示待处理数字角标。
- `needs_me`、“等你处理”分组、卡片“下一步”面板的计数改为“当前成员可操作的数量”。
- 指名给某成员的事项（`human:M-n`）只对该成员和管理员可操作，其他成员只读。
- 通知已读状态改为按成员分开保存。
- 飞书第一期不变：只绑管理员、推送全部项目（管理员看全部）。C-990 再改为每人绑定、按授权推送、高风险只推管理员。飞书按钮执行命令时的 Actor 取绑定成员（第一期即管理员）。

## 9. 威胁模型

### 9.1 资产与信任边界

- 控制主机的数据目录（数据库、附件、凭据、会话哈希）归主机用户 0700，Agent 账号无权读（ADR 0002 / 0012）。
- Workbench 只监听回环地址；外部访问只经 Tailscale Serve（本机 HTTPS 反向代理）进来。
- 同机还有每项目、每机器的 Agent 账号（ADR 0012）；`local` 执行模式下 Agent 与主机同一账号。

### 9.2 同机 Agent 账号能做什么、为什么不能冒充成员

Agent 账号**能**：

- 直接连 Workbench 和 MCP 的回环端口，发任意 HTTP 请求和任意请求头，包括伪造 `Origin`、`X-Forwarded-For`、`Tailscale-User-Login` 这类身份头；
- 用自己的 MCP Token 调用本 Assignment 白名单内的工具；
- 读世界可读的系统文件、看到进程名。

Agent 账号**不能**冒充成员，原因：

1. **身份只来自会话 Cookie，不来自请求头。** Tailscale Serve 转发时会加身份头，但 Workbench 收到的连接都来自回环地址，服务端分不清这个连接是 Serve 转来的，还是同机 Agent 直接连的。所以任何转发身份头都不可信，本设计完全不读它们（这也是第 1 题不选“Tailscale 身份免密登录”的原因：要安全就得改成 Unix socket 加对端 UID 校验或进程内 tsnet，属于架构改动）。
2. **拿不到会话。** 会话令牌 256 位随机，只在成员浏览器的 HttpOnly Cookie 里；库里只有哈希，而 Agent 读不到数据库。
3. **猜不到密码。** 至少 12 位、scrypt；登录和邀请接受都限流并有固定失败延时（§4.4）。邀请令牌同样 256 位、只存哈希、一次性、有过期。
4. **不能用 MCP Token 开 Workbench。** Workbench 只认会话 Cookie，`Authorization: Bearer` 不算会话；能力指南、记忆、Assignment 运维等路由见到它直接拒绝（现有行为）。
5. **不能当 CLI 的“人”。** CLI 无 Token 时以管理员身份直接打开数据库；Agent 账号打不开数据目录，只能用 Token 模式，而 Token 模式只能调用该 Token 的工具。
6. **不能借 Agent 工具写人类身份。** 所有人类身份字段由认证层填写，Agent 工具没有 `member_id` / `resolved_by` 参数（§7.3）；PM Office 代记要绑定来源作者（§7.2）。
7. **Origin 检查不是认证。** 它只防浏览器跨站请求；Agent 能伪造 Origin，但伪造了也没有会话。

**前提：多成员只在隔离执行模式下开放。** `local` 执行模式下 Agent 与主机同一账号，可以直接读数据库、以管理员身份跑 CLI，上述 2、5 不成立。所以服务端执行配置为 `local` 模式（`ExecutionConfig.mode = "local"`）时，拒绝创建邀请（返回明确错误）；已有的非管理员成员在这种配置下也不能登录。测试环境用显式配置开关绕过。

### 9.3 CLI

CLI 无 Token = 本机主机用户 = 管理员（Actor 取在职 owner 的 `member_id`，`via = "cli"`）。成员和观察者没有主机 shell，不使用 CLI。Token 模式行为不变。

### 9.4 网络入口

- 仍只经 Tailscale Serve；Workbench 继续只监听回环地址，不新增对外监听。
- tailnet 访问规则只放行受邀成员的设备访问 Workbench 的 HTTPS 端口，不放行到 mac-mini、CI 等其它机器和 SSH。由所有者在 Tailscale 后台操作，张良在开放第一个成员时给编号步骤（人工事项，不挡合并）。
- 即使访问规则配错，进入 tailnet 的人没有账号也只能看到登录页。

### 9.5 其它威胁

| 威胁 | 对策 |
|---|---|
| 会话固定 | 登录和接受邀请都签发全新令牌，不接受客户端给的标识；登录时注销请求带来的旧会话；Cookie SameSite=Strict + HttpOnly |
| 成员越权（换项目编号、直接调接口） | 每个请求重读授权；未授权与不存在同一 403；命令分级白名单默认拒绝；高风险集中判定 |
| 停用后仍在用 | 停用同事务注销会话并关闭实时流；每个请求重读状态 |
| 权限变更与并发命令竞态 | Actor 在命令写事务内构造（§3.3） |
| 邀请链接泄露 | 一次性、默认 72 小时、可撤销、只存哈希、令牌在 `#` 后；泄露窗口内被用掉时管理员在成员页能看到并停用 |
| 一个人输错锁住所有人 | 按登录名计数（§4.4） |
| 通过跨项目接口看到别的项目 | `/api/refs/resolve` 按授权过滤；共享文件库第一期仅管理员；实时流不跨项目 |
| 成员内容注入页面 | 沿用 React 转义与现有正文渲染规则，不新增 HTML 渲染 |

## 10. 不做（本期）

- Tailscale 身份免密登录、OIDC/SSO、两步验证；
- 按动作逐项授权的细粒度角色；成员之间互相管理；转让管理员；
- 成员使用 CLI；
- 历史记录回填到具体成员；
- 飞书按成员推送（C-990 做）。

## 11. 后果

- 好处：多人可用，越权路径集中在三处（认证构造 Actor、命令分级表、`adminOnlyReason`），新命令默认只给管理员。
- 代价：`Author` 格式扩展要改 76 处比较和 3 处 SQL；`members` 表重建；Needs You 需要按成员计算可操作状态，缓存只能缓存源数据（现有 C-319 已如此）。
- 风险：漏改某处“人类放行”会让成员拿到管理员能力。对策：计划附录列全了位置；C-987 / C-988 的契约测试按附录逐类覆盖（每个 A 类命令用 member 和 observer 各调一次必须被拒）。
