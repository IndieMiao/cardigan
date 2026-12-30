import {
  composeRoleOverlay,
  HOST_OPS_ROLE_TOOLS,
  ROLE_TOOL_ALLOWLISTS,
  STANDING_INVARIANTS,
  STANDING_ROLE_TOOLS,
  validateRole,
} from "@cardigan/domain";
import { describe, expect, test } from "vitest";
import { composeRolePrompt } from "./prompt.js";
import {
  corePromptFor,
  DECISION_ATTACHMENT_RULE,
  DECISION_QUESTION_RULE,
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_LAUNCH,
  type DefaultRoleId,
  defaultRoleDefinition,
  EXPERIMENT_PRODUCER_PROMPT,
  HOST_OPS_OFFICE_MENTION_RULES,
  HUMAN_ACTION_MERGE_RULE,
  instructionsFor,
  isDefaultRoleId,
  MENTION_FIELD_RULE,
  NO_DEVICE_EMULATOR_RULE,
  PM_DECISION_SUGGESTION_RULE,
  PM_EXPERIMENT_RECOMMENDATION_RULE,
  PM_EXPERIMENT_REDO_ASSETS_RULE,
  PM_EXPERIMENT_TEMPLATE_RULE,
  PM_HANDS_ON_EXPERIMENT_RULE,
  PM_HOST_MATTERS_RULE,
  PM_NO_CODE_TEMPLATE_RULE,
  PM_OFFICE_MENTION_FIRST_LINE_RULE,
  PM_OFFICE_MENTION_RULES,
  PM_OWNER_REQUIRED_RULE,
  PM_PLAIN_SUMMARY_RULE,
  PM_PRE_MERGE_CHECK_RULE,
  PM_REPOSITORY_READ_RULE,
  PM_SAME_CARD_DECISION_RULES,
  PM_UI_VERIFICATION_RULES,
  PRODUCER_PLAIN_CHANGE_RULE,
  REVIEW_CONVERGENCE_RULES,
  REVIEWER_PRE_MERGE_CHECK_RULE,
  SHELL_TEMP_CLEANUP_RULE,
} from "./role-pack.js";

const launch = { harness: "codex", launch_profile_ref: "fixture" } as const;

test.each([
  "reviewer",
  "independent_reviewer",
  "design_director",
  "designer",
  "tester",
  "pm",
] as const)(
  "%s explains the mandatory impact and when a follow-up is allowed",
  (role) => {
    const body = instructionsFor(role);
    for (const field of [
      "data_or_permission",
      "functional",
      "ux_only",
      "followup_card_id",
    ])
      expect(body).toContain(field);
  },
);

test.each([
  "reviewer",
  "independent_reviewer",
  "design_director",
  "designer",
  "tester",
  "pm",
] as const)("C-413: %s permits proven major follow-up findings", (role) => {
  const body = instructionsFor(role);
  for (const phrase of [
    "新增 critical 仍须带 proof",
    "新增 major 必须是必改问题（`must_fix=true`）且 `proof` 非空",
    "可执行的复现步骤、脚本或引用证据附件",
    "新增 minor 和建议不提交为审核问题",
    "驳回正常计入轮数",
    "不因问题是后续发现而另开 PM 拍板",
  ])
    expect(body, role).toContain(phrase);
  expect(body).not.toContain("要新开问题必须是 critical 并带 proof");
});

test("C-574: both default code review roles publish the same rejection criteria", () => {
  const criteria = (role: DefaultRoleId) =>
    defaultRoleDefinition(role, launch)
      .instructions?.split("## 什么问题必须改\n")[1]
      ?.split("\n## ")[0]
      ?.trim();
  const reviewer = criteria("reviewer");
  expect(reviewer).toBeTruthy();
  expect(criteria("independent_reviewer")).toBe(reviewer);
  expect(criteria("design_director")).toBeUndefined();
  expect(reviewer).toMatchSnapshot();
});

test("fast patch self-review is advisory and plan reading follows card scope", () => {
  for (const role of ["coder", "pm"] as const)
    expect(instructionsFor(role)).toContain(
      "按需查阅 `docs/development-plan.md`",
    );
  const coder = instructionsFor("coder");
  expect(coder).toContain("同会话启动子进程自审");
  expect(coder).toContain("自审只作参考，不是正式审核或门槛");
  expect(coder).toContain("仍须同 SHA 预检和最终合并检查");
});

test.each(Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])(
  "C2a %s separates local diagnostics from trusted remote checks",
  (role) => {
    const body = instructionsFor(role);
    for (const phrase of [
      "卡片和既有权限允许范围",
      "增量构建、lint、deps、相关单测",
      "`vitest related` 或 `--changed`",
      "改 `packages/domain`（含测试）",
      "pnpm --filter @cardigan/domain test:types",
      "本地不跑全量测试和 e2e",
      "不作为审核或合并依据",
      "绑定 `run_id`、SHA 和候选树",
      "流程版本 ≤2 的旧卡继续沿用已有交付与审核门禁",
      "流程版本 ≥3 要求预检却缺工具或检查环境时报告阻塞",
      "不自行升级角色或流程版本",
      "不要设法绕过主机限流",
    ])
      expect(body, role).toContain(phrase);
    expect(body.split("本地自测只在")).toHaveLength(2);
    expect(body).not.toContain("全量检查交给合并检查");
  },
);

test("C2a author self-checks do not replace independent reviews", () => {
  expect(instructionsFor("coder")).toContain(
    "子 Agent 自检只是建议，不能代替正式代码审核或独立复核",
  );
  expect(instructionsFor("coder")).toContain("不因此改变审核员工隔离要求");
});

test("C2b authors hand completion to the system only on the fifth flow level", () => {
  const coder = instructionsFor("coder");
  expect(coder).toContain("流程版本 ≤4 时，主产出工作项的负责人可以提交");
  expect(coder).toContain("流程版本 ≥5 的 review 模板由系统");
  expect(coder).toContain("作者不手工提交");
  expect(coder).toContain("系统汇总不代替模板要求的完成验收或最终合并检查");
  expect(PRODUCER_PLAIN_CHANGE_RULE).toContain("流程版本 ≥5 的产出交付可填写");
  expect(PRODUCER_PLAIN_CHANGE_RULE).toContain("≤4 的产出交付不填它");
});

test("C2a author prechecks bind the committed SHA and preserve old-card behavior", () => {
  const body = instructionsFor("coder");
  for (const phrase of [
    "本卡固定的 `flow_version`，不按项目当前偏好推断",
    "流程版本 ≥3 且启用合并闸门的 Git 交付",
    "先本地 commit，再调用 `request_check({work_item_id, idempotency_key})`",
    "主机读取登记分支 HEAD，不接受自报 SHA、路径、命令或执行器",
    "只有本产出项当前 active Assignment 可请求",
    "同一提交已有排队或运行中的预检时等待结果，不重复请求",
    "预检期间又有新 commit 时直接用新的幂等键 `request_check`，旧预检由系统取消并由新提交顶替",
    "本会话门铃",
    "`status=passed`、`head_sha` 与待交付完整 SHA 一致后再 `submit_delivery`",
    "新 commit 必须重新预检",
    "相同 SHA 不因基线前进而失去交付资格",
    "预检不能代替最新基线候选树的最终合并检查",
    "流程版本 ≤2 的旧卡不调用 `request_check`",
    "非 Git 交付或未启用合并闸门时沿用原规则",
    "不降级跳过预检，不自行升级角色、Token 或卡片版本",
  ])
    expect(body).toContain(phrase);
});

test("C2a author distinguishes precheck repair from same-version merge recheck", () => {
  const body = instructionsFor("coder");
  for (const phrase of [
    "`get_card.card.check_attempts`",
    "`get_check_log({card_id, attempt_id, offset?, limit?})`",
    "属于本卡的问题在原会话修复、commit",
    "新的幂等键 `request_check`",
    "不能用 `request_recheck` 重跑预检",
    "环境故障无法自行解决时报告阻塞",
    "`request_recheck({card_id, reason, idempotency_key})`",
    "流程版本 ≥2 的 A1 系统退回后的原版本合并重查",
    "只有本卡主产出项当前 active Assignment",
    "尚无新交付、整组产出 SHA 和受信树未变",
    "登记分支 HEAD 仍为原提交",
    "失败与本卡无关并写明理由和证据",
    "每组 SHA 只能使用一次",
    "审核沿用仍由服务端核验",
    "真实回归先修复并正常重新交付",
    "版本 1 不使用作者重查",
  ])
    expect(body).toContain(phrase);
});

test.each(["reviewer", "independent_reviewer"] as const)(
  "C2a %s reviews only the applicable prechecked SHA without acquiring producer tools",
  (role) => {
    const body = instructionsFor(role);
    for (const phrase of [
      "本卡固定的 `flow_version`",
      "流程版本 ≥3 且启用合并闸门的 Git 交付",
      "只审核已有通过预检的 SHA",
      "`get_card.card.prechecks`",
      "`status=passed`、`head_sha` 等于当前交付完整 SHA",
      "缺失、失败、仍在运行或 SHA 不符时报告阻塞",
      "流程版本 ≤2 的旧卡沿用原审核门禁",
      "非 Git 交付或未启用合并闸门时沿用原规则",
      "需要复现时本地只跑卡片允许的相关检查",
      "远程 run",
      "不替作者请求预检或重查",
      "预检通过不代替正式审核、独立复核或最终合并检查",
    ])
      expect(body).toContain(phrase);
    const tools = defaultRoleDefinition(role, launch).allowed_tools;
    expect(tools).toContain("get_check_log");
    expect(tools).not.toContain("request_check");
    expect(tools).not.toContain("request_recheck");
  },
);

const BASE_TOOLS = [
  "project_snapshot",
  "read_attachment",
  "get_check_log",
  "whoami",
  "get_card",
  "get_updates",
  "ack_events",
  "post_comment",
  "heartbeat",
  "finish_run",
  "report_blocker",
  "request_human_action",
  "request_decision",
  "upload_attachment",
  // C-685: every role reads and writes the shared file library by default.
  "list_shared_files",
  "get_shared_file",
  "upload_shared_file",
  "commit_shared_file",
  // C-726: read-only capability usage notes.
  "get_capability_guide",
  // C-880: read, search and propose project memory.
  "list_memory",
  "get_memory",
  "search_memory",
  "propose_memory_change",
];

test("C-293 PM Ops assigns ready work and leaves capacity enforcement to the scheduler", () => {
  const body = instructionsFor("pm");
  const ops = body.split("## PM Ops（后台）")[1] ?? "";
  for (const rule of [
    "产出项及按旧版规则需 PM 指派的验证项就绪且有合格员工时即指派",
    "排队由系统调度器按并发上限处理",
    "PM 不另设人工并发限制，以系统上限为准",
    "不得依据评论或口头约定另设并发数量限制",
    "project_snapshot.run_capacity",
    "不把容量摘要作为压住就绪工作项的依据",
    "`total_running` 为含常驻的绝对全部",
    "`running` 为上限对应的非常驻占用",
    "常驻 PM Office/Ops 和 host_ops 不占额度、不排容量队列",
    "工作项级 PM 不豁免",
    "摘要不可用时写“未核”",
    "由人调整系统设置",
    "不自行修改容量或重启会话",
  ])
    expect(ops).toContain(rule);
  expect(defaultRoleDefinition("pm", launch).allowed_tools).toEqual(
    STANDING_ROLE_TOOLS,
  );
  // Flow Lite: role-rule changes are PM-handled and announced, no longer an Ops-only exception.
  expect(body).toContain("角色规则改动等其它事项由你或系统处理");
});

test("C-731 only the pm default pack gains get_capability_guide among standing roles", () => {
  expect(defaultRoleDefinition("pm", launch).allowed_tools).toContain(
    "get_capability_guide",
  );
  expect(defaultRoleDefinition("host_ops", launch).allowed_tools).not.toContain(
    "get_capability_guide",
  );
});

describe("C-226 PM Ops read-only subagent checks", () => {
  const body = instructionsFor("pm");
  const ops = body.split("## PM Ops（后台）")[1] ?? "";

  test("delegation is scoped to Claude Code Ops and falls back to the parent", () => {
    for (const rule of [
      "只适用于 PM Ops 且当前 harness 为 Claude Code（claude-code）",
      "一轮涉及 2 张及以上卡片，或单卡核对量大",
      "每张卡或每项独立核对开一个只读子 Agent",
      "遵守主机并发上限",
      "非 Claude Code harness 不适用，由本人核对",
      "不适用于 PM Office 或工作项级 PM",
      "超时、失败或工具不可用时，由本人接手",
    ])
      expect(ops).toContain(rule);
    expect(body.split("## PM Ops（后台）")[0]).not.toContain(
      "只读子 Agent 并行核对",
    );
    for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
      if (role !== "pm")
        expect(instructionsFor(role)).not.toContain("只读子 Agent 并行核对");
  });

  test("the child allowlist contains only the five existing read tools", () => {
    const allowlist = ops.split("工具白名单仅为 ")[1]?.split("，且")[0] ?? "";
    const tools = [...allowlist.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect(tools).toEqual([
      "get_card",
      "get_updates",
      "read_attachment",
      "project_snapshot",
      "list_needs_you",
    ]);
    const role = defaultRoleDefinition("pm", launch);
    expect(role.allowed_tools).toEqual(expect.arrayContaining(tools));
    for (const rule of [
      "只能使用当前身份已有的工具",
      "禁止调用白名单外的工具",
      "不得通过 CLI、HTTP、文件写入或再委派绕过限制",
      "不得读取或打印凭据、环境变量值",
    ])
      expect(ops).toContain(rule);
  });

  test("writes and Run protocol stay with the parent despite the shared identity", () => {
    const writes =
      ops
        .split("子 Agent 只返回结论和证据，不执行任何写操作：")[1]
        ?.split("\n")[0] ?? "";
    for (const tool of [
      "assign",
      "resolve_delegated_decision",
      "request_decision",
      "post_comment",
      "update_card",
      "ack_events",
      "finish_run",
    ])
      expect(writes).toContain(`\`${tool}\``);
    expect(writes).toContain("确认或退回");
    expect(writes).toContain("全部由 PM Ops 本人看过结论后执行");
    expect(writes).toContain("ACK、心跳和结束操作也只由本人负责");
    for (const rule of [
      "共用 Token 和 Assignment 身份",
      "只靠规则约束只读",
      "误写会记在本人名下",
      "不能声称已有技术隔离",
      "发现越界立即停止该子 Agent",
    ])
      expect(ops).toContain(rule);
  });

  test("reports preserve evidence while system-verified facts are not checked twice", () => {
    for (const rule of [
      "结论、证据和未核事项",
      "交付编号和完整 SHA",
      "审核编号及其绑定的交付",
      "时间线条目或事件 seq",
      "相关员工的 Assignment",
      "附件编号与相关原文",
      "没读到的标为“未核”",
      "建议不能代替正式审核",
      "系统已验证的身份、版本和检查事实不重新逐项核验",
      "只有异常、冲突或实际业务判断需要的原文才补读",
      "写操作由服务端按最新状态重核权限和目标",
    ])
      expect(ops).toContain(rule);
  });
});

test("host operations keeps v3 outage safeguards and C-200 context guidance without new tools", () => {
  const role = defaultRoleDefinition("host_ops", launch);
  expect([...role.allowed_tools].sort()).toEqual(
    [...HOST_OPS_ROLE_TOOLS].sort(),
  );
  const body = instructionsFor("host_ops");
  for (const rule of [
    "10 分钟内有 3 个及以上",
    "先不重启",
    "有会话恢复活动或新 Run 正常开始工作",
    "每个会话只恢复一次",
    "恢复后 15 分钟内再次失活",
    "Agent 仍在改代码或跑测试时不能重启",
    "context_session_id",
    "以自身 Assignment 和当前 context_session_id 换会话",
    "未主动处理时系统会在空闲时自动换会话",
    "20%",
    "15%",
    "审计",
  ])
    expect(body).toContain(rule);
});

test("a bell handoff directs operations to the cause-bound restart or a specific refusal", () => {
  const body = instructionsFor("host_ops");
  for (const text of [
    "收到 bell_wake_escalated 就读取 host_ops_read_diagnostics",
    "handoff_event_id",
    "cause_id 作为 dispatch_stall_id",
    "不直接开人工待办",
    "记录未尝试的具体原因",
    "stale_target 时重读诊断",
    "已尝试但被拒",
  ])
    expect(body).toContain(text);
});

describe("default role kinds (p2v-12 §2.3)", () => {
  test("every default role has an explicit kind", () => {
    expect(DEFAULT_ROLE_KINDS).toEqual({
      pm: "standing",
      host_ops: "standing",
      coder: "produce",
      frontend_engineer: "produce",
      ui_ux_designer: "produce",
      reviewer: "verify",
      independent_reviewer: "verify",
      designer: "verify",
      tester: "verify",
      design_director: "verify",
    });
    for (const [id, kind] of Object.entries(DEFAULT_ROLE_KINDS)) {
      expect(isDefaultRoleId(id)).toBe(true);
      expect(defaultRoleDefinition(id as DefaultRoleId, launch).kind).toBe(
        kind,
      );
    }
  });

  test("ui_ux_designer is a producer with exactly the planned tools", () => {
    const role = defaultRoleDefinition("ui_ux_designer", launch);
    expect(role).toMatchObject({
      role_id: "ui_ux_designer",
      display_name: "UI/UX 设计师",
      kind: "produce",
      capabilities: ["produce", "browser"],
      worktree: "write",
    });
    expect([...role.allowed_tools].sort()).toEqual(
      [
        ...BASE_TOOLS,
        "submit_delivery",
        "request_recheck",
        "request_check",
      ].sort(),
    );
    // Plan §2.3 grants no attachment reading to the designer (C-104 V-476).
    expect(role.allowed_tools).toContain("read_attachment");
    expect(role.allowed_tools).not.toContain("submit_review");
    expect(role.allowed_tools).not.toContain("withdraw_review");
    for (const tool of role.allowed_tools)
      expect(ROLE_TOOL_ALLOWLISTS.produce).toContain(tool);
    expect(validateRole(role).ok).toBe(true);
  });

  test("design_director is a verifier with exactly the planned tools", () => {
    const role = defaultRoleDefinition("design_director", launch);
    expect(role).toMatchObject({
      role_id: "design_director",
      display_name: "设计总监",
      kind: "verify",
      capabilities: ["verify", "browser"],
      worktree: "readonly",
    });
    expect([...role.allowed_tools].sort()).toEqual(
      [...BASE_TOOLS, "submit_review", "withdraw_review"].sort(),
    );
    expect(role.allowed_tools).not.toContain("submit_delivery");
    for (const tool of role.allowed_tools)
      expect(ROLE_TOOL_ALLOWLISTS.verify).toContain(tool);
    expect(validateRole(role).ok).toBe(true);
  });

  test("existing default roles keep their kind, worktree and tools", () => {
    expect(defaultRoleDefinition("designer", launch)).toMatchObject({
      kind: "verify",
      worktree: "readonly",
      capabilities: ["verify"],
    });
    expect(defaultRoleDefinition("designer", launch).allowed_tools).toContain(
      "read_attachment",
    );
    expect(defaultRoleDefinition("coder", launch)).toMatchObject({
      kind: "produce",
      worktree: "write",
    });
  });

  test("the design roles default to cross-model launch settings", () => {
    expect(DEFAULT_ROLE_LAUNCH).toEqual({
      frontend_engineer: {
        harness: "claude-code",
        launch_profile_ref: "claude-opus",
      },
      ui_ux_designer: { harness: "codex", launch_profile_ref: "codex-astra" },
      design_director: {
        harness: "claude-code",
        launch_profile_ref: "claude-opus",
      },
      independent_reviewer: {
        harness: "claude-code",
        launch_profile_ref: "claude-opus",
      },
    });
  });

  test("design role prompts describe their own work only", () => {
    const designer = defaultRoleDefinition("ui_ux_designer", launch);
    expect(designer.instructions).toContain("`kind=design`");
    expect(designer.instructions).toContain("`kind=card_completion`");
    expect(designer.instructions).not.toContain("`submit_review`");
    expect(designer.instructions).toContain("`read_attachment`");
    const director = defaultRoleDefinition("design_director", launch);
    expect(director.instructions).toContain("`read_attachment`");
    expect(director.instructions).toContain("设计稿评审和界面实现验收");
    expect(director.instructions).not.toContain("`submit_delivery`");
  });
});

test("C-268: UI implementation reviews require versioned evidence within the existing verifier boundary", () => {
  const director = instructionsFor("design_director");
  for (const phrase of [
    "设计稿评审：先用 `read_attachment`",
    "可写构建目录里构建交付提交",
    "HEAD 与当前交付的完整 SHA 一致",
    "不得打开生产 Workbench",
    "不得读生产库",
    "不使用生产副本",
    "只起本地 Web，不跑派发、合并等后台循环",
    "非生产规模数据",
    "scrollWidth",
    "文案逐字核对",
    "`submit_review.attachments`",
    "上传失败不能声称证据已留存",
    "worker 数不超过主机限流配置的上限",
  ])
    expect(director).toContain(phrase);
  const pm = instructionsFor("pm");
  for (const rule of PM_UI_VERIFICATION_RULES) expect(pm).toContain(rule);
  for (const phrase of [
    "`role_id=design_director`",
    "`required=true`",
    "`target_work_item_id`",
    "`completion_criteria`",
    "新交付须重新验证",
    "独立复核员不能是本次交付的作者",
    "待上线后试行",
    "结论一致才在开发方案宣布正式切换",
    "不能清除旧项绕过门禁",
  ])
    expect(pm).toContain(phrase);
  expect(pm).not.toContain("请其做截图核对");
  expect(pm).not.toContain("界面卡改由独立复核员截图核对");
  expect(PM_UI_VERIFICATION_RULES.join("\n")).not.toContain("@");
});

test.each(["pm", "design_director"] as const)(
  "C-288: %s uses synthetic data with explicit source and scale",
  (role) => {
    const instructions = instructionsFor(role);
    for (const phrase of [
      "合成数据生成器（C-287 另卡交付）",
      "生成器交付前继续使用已有合成夹具",
      "不把新入口称为已可用",
      "结论必须标明数据来源和规模",
      "非生产规模数据",
    ])
      expect(instructions).toContain(phrase);
    expect(instructions).not.toContain("去敏快照");
  },
);

test("P2a-14: independent reviewer has only the planned verify tools and boundaries", () => {
  const role = defaultRoleDefinition("independent_reviewer", launch);
  expect(role).toMatchObject({
    display_name: "独立复核",
    kind: "verify",
    capabilities: ["verify", "browser"],
    worktree: "readonly",
  });
  // An exact allowlist also excludes delivery, PM and host_ops tools.
  expect([...role.allowed_tools].sort()).toEqual(
    [
      ...BASE_TOOLS,
      "submit_review",
      "withdraw_review",
      // C-611: reviewers request macOS evidence for the delivery directly.
      "request_macos_check",
    ].sort(),
  );
  expect(validateRole(role).ok).toBe(true);
  for (const phrase of [
    "命中高危路径或人标记为高危的卡",
    "安全、权限和数值规则",
    "不复查 `code_review` 已覆盖",
    "`target_sha` 必须等于交付的 `subject`",
    "有阻塞问题必须标为 must_fix 并退回",
    "轮数只计驳回；轮数用完由系统自动加轮，同一验证项连续第 3 次驳回先开对齐回合，双方有分歧才交 PM",
    "复核员不能是本次交付的作者，不追溯历史 Assignment",
    "可写构建目录",
    "worker 数不超过主机限流配置的上限",
  ])
    expect(role.instructions).toContain(phrase);
});

test("C-610: every verifier role states review convergence once; PM only handles disputes and follow-up drafts", () => {
  for (const role of [
    "reviewer",
    "independent_reviewer",
    "design_director",
  ] as const) {
    const body = instructionsFor(role);
    for (const rule of REVIEW_CONVERGENCE_RULES)
      expect(body.split(`- ${rule}`).length - 1, role).toBe(1);
  }
  const rules = REVIEW_CONVERGENCE_RULES.join("\n");
  // The prompt names exactly the bases the server accepts.
  for (const key of Object.keys(STANDING_INVARIANTS))
    expect(rules).toContain(`\`${key}\``);
  for (const phrase of [
    "`ACn`",
    "`INVn`",
    "`PCn`",
    "没有依据的必改项由系统记为后续跟进，不挡合并",
    "同一验证项第 2 次驳回时必须带 `pass_conditions`",
    "之后的审核只核对清单",
    "连续第 3 次驳回时系统开作者与审核员的对齐回合，不交 PM 加轮",
    "只有分歧才交 PM 裁决",
    "不提守卫类必改项",
    "安全、权限、数值边界问题照常是必改项",
    "第 1 次驳回附带的清单不生效",
    "impact 为 `data_or_permission` 的数据、权限或数值上限错误不受清单限制",
    "引用 `PCn` 时按该通过条件的依据",
    "要求移除多余确认或停摆的意见不算守卫",
  ])
    expect(rules).toContain(phrase);
  const pm = instructionsFor("pm");
  for (const phrase of [
    "系统先开作者与审核员的对齐回合，产出不变量清单后自动继续，不交 PM 加轮",
    "只有对齐出现分歧",
    "`get_card.follow_up_draft`",
    "由你判断是否用 `create_card` 开卡",
    "`project_snapshot.review_convergence.rejection_streak_episodes`",
  ])
    expect(pm).toContain(phrase);
  expect(pm).not.toContain("同一验证项连续第 3 次驳回、交付与需求不一致");
  expect(instructionsFor("coder")).not.toContain(REVIEW_CONVERGENCE_RULES[0]);
});

test("C-619: a held verifier answers only decision-bound questions; PM asks with decision_id", () => {
  for (const role of [
    "reviewer",
    "independent_reviewer",
    "design_director",
  ] as const) {
    const body = instructionsFor(role);
    for (const phrase of [
      "`issue_instruction` 绑定这条拍板（`decision_id`）的提问会唤醒你",
      "用 `post_comment` 回复该条（`reply_to`）",
      "不能提交审核结论、处理拍板或推进合并",
      "普通评论不会唤醒等待中的审核项",
    ])
      expect(body, role).toContain(phrase);
  }
  const pm = instructionsFor("pm");
  for (const phrase of [
    "用 `issue_instruction` 对该审核项下指令并传 `decision_id` 绑定这条拍板",
    "拍板已结、交付已换版本或审核员已更换时不会唤醒",
    "审核员回复该指令后系统通知你",
    "普通评论或提醒不会唤醒等待中的审核员",
  ])
    expect(pm).toContain(phrase);
  expect(instructionsFor("coder")).not.toContain("绑定这条拍板");
});

test("C-618: verifiers mark platform-blocked evidence pending; authors supply it on a new delivery", () => {
  const rules = REVIEW_CONVERGENCE_RULES.join("\n");
  for (const phrase of [
    "`evidence_pending={items, blocker}`",
    "证据待补不是通过",
    "不算驳回、不消耗轮数、不重置连续驳回",
    "代码或功能必改照常写进 `issues`",
    "`evidence_attachments`",
    "`evidence_not_applicable`",
    "旧版本上的证据不能沿用",
  ])
    expect(rules).toContain(phrase);
  for (const role of ["coder", "frontend_engineer"] as const) {
    const body = instructionsFor(role);
    expect(body).toContain("`pending_evidence`");
    expect(body).toContain("系统会通知你补证，只补仍适用的证据");
  }
});

// C-162: wording copied independently of role-pack.ts.
const MERGE_RULE =
  "只有凭据或外部账号这类前置操作（例如需要人提供或轮换凭据、在外部账号后台完成配置）不完成就不能合并时，`request_human_action` 才传 `blocks_merge=true` 并填写 `prerequisite=credential|external_account`；现场验证、实测、请人看看、知会或可以事后补做的，默认不挡合并，作为合并后的跟进项。";

test("C-162: every default role says when request_human_action must hold the merge, in one wording", () => {
  expect(HUMAN_ACTION_MERGE_RULE).toBe(MERGE_RULE);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    const body = instructionsFor(role);
    expect(body, role).toContain("`request_human_action`");
    // Each prompt states the rule exactly once, right where the tool is named.
    expect(body.split(MERGE_RULE).length - 1, role).toBe(1);
    for (const line of body
      .split("\n")
      .filter((l) => l.includes("request_human_action")))
      expect(
        line.includes(MERGE_RULE) ||
          body.split("\n")[body.split("\n").indexOf(line) + 1] ===
            `- ${MERGE_RULE}`,
        `${role}: ${line}`,
      ).toBe(true);
  }
});

test("C-866: every default role cleans temp files only by a named $TMPDIR subdirectory", () => {
  for (const phrase of [
    '`rm -rf "$TMPDIR/<字面量名字>"`',
    "不要对 `$TMPDIR` 本身执行 rm、rmdir 或 `find -delete`",
    "`-maxdepth 1`",
    "没赋值的变量",
    "删目录前先 `cd` 回工作区根目录",
    "不要删当前所在目录或它的上级",
    "删不掉就留着，不反复尝试",
  ])
    expect(SHELL_TEMP_CLEANUP_RULE).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    const body = instructionsFor(role);
    expect(body.split(SHELL_TEMP_CLEANUP_RULE).length - 1, role).toBe(1);
    expect(corePromptFor(role), role).toContain(`- ${SHELL_TEMP_CLEANUP_RULE}`);
  }
});

test("C-892: only the pm role reads code from the base clone, read-only, with the commit and 未核", () => {
  for (const phrase of [
    "`CARDIGAN_REPO_GIT_DIR`",
    "`CARDIGAN_REPO_REF`",
    'git --git-dir="$CARDIGAN_REPO_GIT_DIR" show "$CARDIGAN_REPO_REF:<路径>"',
    "`ls-tree`、`grep`、`log`",
    "不 checkout、fetch、pull、worktree、commit",
    "也不做任何其它写操作",
    "引用代码时写明提交号",
    "可能比中心仓库落后",
    "变量没设置或命令读不了时如实写“未核”，不估",
  ])
    expect(PM_REPOSITORY_READ_RULE).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    expect(instructionsFor(role).includes(PM_REPOSITORY_READ_RULE), role).toBe(
      role === "pm",
    );
  expect(corePromptFor("pm")).toContain(`- ${PM_REPOSITORY_READ_RULE}`);
});

test("C-948: pm picks the experiment template, adds a tester and restarts adopted work from mainline", () => {
  for (const phrase of [
    "实验、技术验证、前瞻测试、原型、可行性、真机性能对比",
    "结论不打算直接合进主线",
    "实验模板 `experiment`",
    "`kind=verify`、`role_id=tester`、`target_work_item_id` 指向实验产出项",
    "“按实验开需求”或直接开需求卡",
    "从主线重新做",
    // C-1087: promotion is the one way an experiment commit reaches mainline.
    "除直接转正外，不直接合并或摘取实验提交进主线",
    "实验代码质量可接受、范围清楚时",
    "实验是原型代码、范围变了或要换做法时",
    "`mode=promote`",
    "`mode=redo`",
    "变基到最新主线后照常预检、代码审核和合并检查",
    "审核看相对主线的完整差异",
    "命中高危路径照常配独立复核",
    // C-1088: one card per experiment, however many versions.
    "都在这一张卡里",
    "“再改一版”",
    "不要每版开新卡",
    "“采纳：从主线重做”或“采纳：直接转正”",
    "从实验最后一版的固定提交开始",
    // C-1113: the renamed option keeps its old name for older decisions.
    "“不采纳，结束实验”（原“放弃”）",
    "附件和产物保留",
  ])
    expect(PM_EXPERIMENT_TEMPLATE_RULE).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    expect(
      instructionsFor(role).includes(PM_EXPERIMENT_TEMPLATE_RULE),
      role,
    ).toBe(role === "pm");
  expect(corePromptFor("pm")).toContain(`- ${PM_EXPERIMENT_TEMPLATE_RULE}`);
});

test("C-1089: pm starts hands-on requirements as an experiment card and keeps merge and security rules", () => {
  for (const phrase of [
    // 1. what counts as hands-on, and iteration on the same card
    "界面观感、玩法、手感、美术效果、动效",
    "即使最终要进主线，也默认先拆实验卡（实验模板 `experiment`）",
    "退回作者在同一张实验卡上接着上一版改出下一版",
    "同卡做不到时才开下一版实验卡，并在目标里写明接续哪一张",
    "所有者满意后再按上一条采纳",
    // 2. migration, permission, security, production data and release stay normal
    "且不涉及数据迁移、权限、安全、正式服数据或对外发布的",
    "涉及数据迁移、权限、安全、正式服数据或发布的，即使要手测，也按正常开发卡走",
    // 3. installable or openable output and screenshots on every version
    "每一版都附可直接安装或打开的产物（安装包、可打开的页面或构建产物）和截图",
    "验收拍板每版只发一条，用 `request_decision` 的 `attachment_ids` 挂上这一版的截图和产物",
    // C-1088: experiment@2 raises that decision itself.
    "实验模板第 2 版的卡由系统在 PM 验收后自动发这一条，PM 不另发",
    // no rule is relaxed
    "采纳后的开发卡照常预检、审核、合并检查，命中高危路径照常配独立复核",
    "实验阶段不合并，不因此放宽任何审核、合并或安全规则",
  ])
    expect(PM_HANDS_ON_EXPERIMENT_RULE).toContain(phrase);
  // Adoption defers to the C-948 rule, which still restarts from mainline.
  expect(PM_EXPERIMENT_TEMPLATE_RULE).toContain(
    "不直接合并或摘取实验提交进主线",
  );
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    expect(
      instructionsFor(role).includes(PM_HANDS_ON_EXPERIMENT_RULE),
      role,
    ).toBe(role === "pm");
  const pm = corePromptFor("pm");
  // Right after the experiment template rule it refers to as 上一条.
  expect(pm).toContain(
    `- ${PM_EXPERIMENT_TEMPLATE_RULE}\n- ${PM_HANDS_ON_EXPERIMENT_RULE}`,
  );
  expect(pm.indexOf(PM_HANDS_ON_EXPERIMENT_RULE)).toBeLessThan(
    pm.indexOf("## 设计卡收尾"),
  );
});

test("C-1113: no-code tasks skip the experiment template; experiment reviews carry PM's recommendation; redo reuses assets", () => {
  // Hands-on only counts when code changes.
  expect(PM_HANDS_ON_EXPERIMENT_RULE).toContain(
    "需要改代码的才算：只出包、调研、出报告这类不改代码的，即使要所有者亲手试用，也按下一条选模板，不开实验卡",
  );
  for (const phrase of [
    "不改代码的任务不用实验模板",
    "只出包（用现有代码打安装包、送签、外发）用“打包发布”模板 `release`",
    "调研、出报告用“产出物”模板 `artifact`",
    "系统不硬拦",
  ])
    expect(PM_NO_CODE_TEMPLATE_RULE).toContain(phrase);
  for (const phrase of [
    "PM 发起或确认实验验收拍板时",
    "实验模板第 2 版的卡在 PM 验收报告时",
    "必须在“再改一版”“采纳：从主线重做”“采纳：直接转正”“不采纳，结束实验”（原“放弃”）中选一个推荐项并写一句理由",
    "没有改动推荐不采纳，有改动推荐从主线重做",
  ])
    expect(PM_EXPERIMENT_RECOMMENDATION_RULE).toContain(phrase);
  for (const phrase of [
    "从主线重做时默认沿用实验素材，不沿用要写理由",
    "所有者选“采纳：从主线重做”后",
    "必须在目标里写明从实验固定提交（`refs/cardigan/experiments/<卡号>/<产出项>`）里取哪些素材文件",
    "不重新生成",
    "确实不沿用的，在目标里写一句理由",
    "系统不硬拦",
  ])
    expect(PM_EXPERIMENT_REDO_ASSETS_RULE).toContain(phrase);
  const rules = [
    PM_NO_CODE_TEMPLATE_RULE,
    PM_EXPERIMENT_RECOMMENDATION_RULE,
    PM_EXPERIMENT_REDO_ASSETS_RULE,
  ];
  for (const rule of rules)
    for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
      expect(instructionsFor(role).includes(rule), role).toBe(role === "pm");
  // Right after the hands-on rule, which refers to the first as 下一条.
  expect(corePromptFor("pm")).toContain(
    [PM_HANDS_ON_EXPERIMENT_RULE, ...rules].map((r) => `- ${r}`).join("\n"),
  );
});

test("C-948: the experiment report guidance names four parts and stays out of every Core Prompt", () => {
  for (const phrase of [
    "提交在当前 worktree",
    "交付时系统固定提交",
    "结论（可行／不可行／有条件可行）",
    "关键数据和证据",
    "代价",
    "建议下一步",
    // C-1088: each version's install package, on top of the last version.
    "安装包和截图用 `upload_attachment` 传到这次交付上",
    "在当前提交上继续改",
  ])
    expect(EXPERIMENT_PRODUCER_PROMPT).toContain(phrase);
  // Delivered only on an experiment producer's start or wake (host worktree).
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    expect(corePromptFor(role), role).not.toContain("结论（可行");
});

test("C-811: every default role titles a decision 请你确认 in plain words and attaches what the owner must see", () => {
  for (const phrase of [
    "`question` 就是拍板标题",
    "“请你确认：……”",
    "不写卡片号、交付号、提交号等内部编号",
    "要引用的编号写进 `context`",
  ])
    expect(DECISION_QUESTION_RULE).toContain(phrase);
  for (const phrase of [
    "看图、看视频",
    "`attachment_ids` 挂在拍板上",
    "`upload_attachment`",
    "不要只在 `context` 里写附件编号或文件名",
  ])
    expect(DECISION_ATTACHMENT_RULE).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    expect(defaultRoleDefinition(role, launch).allowed_tools, role).toContain(
      "request_decision",
    );
    const body = instructionsFor(role);
    for (const rule of [DECISION_QUESTION_RULE, DECISION_ATTACHMENT_RULE])
      expect(body.split(rule).length - 1, role).toBe(1);
  }
});

test("C-918: pm checks the card's pending owner decisions before handing the owner another", () => {
  const [check, overlap, supersede, distinct, refresh] =
    PM_SAME_CARD_DECISION_RULES;
  for (const phrase of [
    "`decider=human`",
    "`escalate`",
    "先用 `get_card` 查本卡和 `affected_cards` 的 `open_decisions`",
    "系统自动发起的验收拍板和合并确认也要列进来",
    "不受下面几条约束",
  ])
    expect(check).toContain(phrase);
  for (const phrase of [
    "内容重叠",
    "合成一条，不并排再挂一条",
    "用 `escalate` 把新内容一并写进去交人",
    "能撤回就撤回后发一条合并好的",
    "等所有者答了旧的那条",
  ])
    expect(overlap).toContain(phrase);
  for (const phrase of [
    "新拍板要取代旧拍板",
    "必须同时把旧拍板撤回或标为被取代",
    "不能只在新拍板正文里写“以这条为准”",
    "手上没有撤回或标为被取代的入口时，不发取代它的新拍板",
    "先等旧的答完，再只就剩下的部分发新的一条",
  ])
    expect(supersede).toContain(phrase);
  for (const phrase of [
    "内容不重叠就照常发",
    "`context` 的第一段写明同卡还有哪条待拍",
    "区别在哪",
  ])
    expect(distinct).toContain(phrase);
  for (const phrase of [
    "被所有者答复",
    "在同一回合核对同卡其它待所有者拍的拍板",
    "更新选项和附件",
    "哪条已过时、以哪份为准",
  ])
    expect(refresh).toContain(phrase);
  const pm = instructionsFor("pm");
  const section = pm.split("## 拍板和汇报")[1]?.split("\n## ")[0] ?? "";
  for (const rule of PM_SAME_CARD_DECISION_RULES) {
    expect(pm.split(rule).length - 1).toBe(1);
    expect(section).toContain(`- ${rule}`);
  }
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    if (role !== "pm")
      for (const rule of PM_SAME_CARD_DECISION_RULES)
        expect(instructionsFor(role), role).not.toContain(rule);
});

test("C-179: pm and reviewer route pre-merge reviews through pre-merge checks, not merge-blocking human actions", () => {
  for (const [role, rule] of [
    ["pm", PM_PRE_MERGE_CHECK_RULE],
    ["reviewer", REVIEWER_PRE_MERGE_CHECK_RULE],
  ] as const) {
    const body = instructionsFor(role);
    expect(body.split(rule).length - 1, role).toBe(1);
    expect(rule).toContain("合并前核对项");
    expect(rule).toContain("只有确实要人在系统外动手的事，才开人工待办");
  }
  expect(PM_PRE_MERGE_CHECK_RULE).toContain(
    "PM Ops 设 pending，PM Office 或人设 passed 或 failed",
  );
  expect(PM_PRE_MERGE_CHECK_RULE).toContain(
    "固定名称“独立复核”的结论只能由 `independent_reviewer` 的 `submit_review` 投影",
  );
  expect(PM_PRE_MERGE_CHECK_RULE).toContain("系统不会自动完成");
});

test("C-192: pm hands matters to the human with a suggestion, reason and prefilled return reason", () => {
  const body = instructionsFor("pm");
  expect(body.split(PM_DECISION_SUGGESTION_RULE).length - 1).toBe(1);
  for (const phrase of [
    "`decider=human`",
    "`escalate`",
    "必须带 `suggestion`",
    "`rationale`",
    "`return_reason`",
    "按建议处理",
    "已过期",
  ])
    expect(PM_DECISION_SUGGESTION_RULE).toContain(phrase);
  for (const role of ["coder", "reviewer"] as const)
    expect(instructionsFor(role)).not.toContain(PM_DECISION_SUGGESTION_RULE);
});

test("deployment instructions keep host ops read-only and preserve context-patrol rules", () => {
  const role = defaultRoleDefinition("host_ops", launch);
  expect(role.allowed_tools).toEqual(HOST_OPS_ROLE_TOOLS);
  expect(role.instructions).toContain(
    "host_ops_read_diagnostics 的 deployment",
  );
  expect(role.instructions).toContain(
    "不能触发部署、重启 server、选要部署的代码或修改主机配置",
  );
  expect(role.instructions).toContain("PM Ops 与 PM Office");
  expect(role.instructions).toContain("context_tokens / context_window_size");
  expect(role.instructions).toContain("context_session_id");
});

test("C-202: pm writes plain summaries with the Q-337 example; producers write the completion's plain change note", () => {
  const pm = instructionsFor("pm");
  expect(pm.split(PM_PLAIN_SUMMARY_RULE).length - 1).toBe(1);
  for (const phrase of [
    "`plain_summary`",
    "`decider=human`",
    "`escalate`",
    "`changed`",
    "`impact`",
    "`risk`",
    "没有就写“无”",
    "详细信息",
    "改写会留审计",
    "开了截图核对开关后，界面卡的截图核对只能由二郎神给结论，PM 只有在它通过时才能代确认合并",
    "开关默认关着，现在行为不变",
    "改了 pm 和独立复核员的角色规则",
  ])
    expect(PM_PLAIN_SUMMARY_RULE).toContain(phrase);
  for (const role of ["coder", "ui_ux_designer"] as const) {
    const body = instructionsFor(role);
    expect(body.split(PRODUCER_PLAIN_CHANGE_RULE).length - 1).toBe(1);
    expect(body).not.toContain(PM_PLAIN_SUMMARY_RULE);
  }
  for (const phrase of [
    "`kind=card_completion`",
    "`plain_summary`",
    "没有就写“无”",
    "`decider=human`",
  ])
    expect(PRODUCER_PLAIN_CHANGE_RULE).toContain(phrase);
  expect(instructionsFor("reviewer")).not.toContain(PRODUCER_PLAIN_CHANGE_RULE);
});

test("C-265: host_ops re-measures performance read-only and never toggles timing itself", () => {
  const body = instructionsFor("host_ops");
  const duty = body.split("\n").find((line) => line.includes("性能复测"));
  expect(duty).toBeDefined();
  for (const term of [
    "tick_profile",
    "request_latency",
    "event_loop_delay",
    "p50",
    "p90",
    "p95",
    "基线",
    "只读",
    "只有人能改",
    "你不能自己打开或关闭",
  ])
    expect(duty).toContain(term);
  // The duty adds no tool: host_ops keeps exactly its whitelist.
  expect(defaultRoleDefinition("host_ops", launch).allowed_tools).toEqual(
    HOST_OPS_ROLE_TOOLS,
  );
});

test("C-263: pm and host_ops mention PM Office only when it has to act or answer", () => {
  const pm = instructionsFor("pm");
  for (const rule of PM_OFFICE_MENTION_RULES) expect(pm).toContain(`- ${rule}`);
  for (const phrase of [
    "只用于需要它动手或回答的事项",
    "界面验收有争议或设计总监无法完成",
    "收尾记录",
    "状态同步",
    "已解决的更正",
    "不提醒 PM Office",
    "不重复提醒",
  ])
    expect(PM_OFFICE_MENTION_RULES.join("\n")).toContain(phrase);

  const hostOps = instructionsFor("host_ops");
  for (const rule of HOST_OPS_OFFICE_MENTION_RULES)
    expect(hostOps).toContain(`- ${rule}`);
  for (const phrase of [
    "人工重启监督器",
    "C-201#203",
    "没有部署记录",
    "写明时间和停服时长",
    "记为“已解释”",
    "才在 C-201 回帖询问",
    "不再提醒 PM Office",
    "真正需要人工说明或动手时",
  ])
    expect(HOST_OPS_OFFICE_MENTION_RULES.join("\n")).toContain(phrase);

  expect(PM_OFFICE_MENTION_FIRST_LINE_RULE).toContain(
    "第一行写清要做什么、对哪个版本",
  );
  expect(PM_OFFICE_MENTION_FIRST_LINE_RULE).toContain(
    "请截图核对 D-xxx（sha）",
  );
  expect(hostOps).toContain(`- ${PM_OFFICE_MENTION_FIRST_LINE_RULE}`);
  expect(pm).not.toContain(PM_OFFICE_MENTION_FIRST_LINE_RULE);
  expect(PM_OFFICE_MENTION_RULES.join("\n")).not.toContain("@");
  for (const role of ["coder", "reviewer", "independent_reviewer"] as const)
    expect(instructionsFor(role)).not.toContain(
      PM_OFFICE_MENTION_FIRST_LINE_RULE,
    );
});

test("C-269: default role text permits only the scoped command and C2b template versions", () => {
  // These exact code literals are not mentions. Names and Assignment IDs stay banned.
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    const prompt = corePromptFor(role, "显示名");
    expect(
      prompt
        .replaceAll("`pnpm --filter @cardigan/domain test:types`", "")
        .replaceAll("`dev@2`", "")
        .replaceAll("`product@1`", "")
        .replaceAll("`ui@1`", "")
        .replaceAll("pnpm --filter @cardigan/web test:ui-snapshots", "")
        .replaceAll("`fast_patch@1`", ""),
      role,
    ).not.toContain("@");
  }
  for (const rules of [PM_OFFICE_MENTION_RULES, HOST_OPS_OFFICE_MENTION_RULES])
    expect(rules).toContain(MENTION_FIELD_RULE);
  expect(MENTION_FIELD_RULE).toContain("不要写 at 符号");
  expect(MENTION_FIELD_RULE).toContain("`mentions` 字段");
  expect(instructionsFor("pm")).toContain(`- ${MENTION_FIELD_RULE}`);
  expect(instructionsFor("host_ops")).toContain(`- ${MENTION_FIELD_RULE}`);
});

test("C-269: pm sends host matters to host_ops, not PM Office", () => {
  expect(PM_HOST_MATTERS_RULE).toContain(
    "交给主机运维（host_ops），不找 PM Office",
  );
  expect(instructionsFor("pm")).toContain(`- ${PM_HOST_MATTERS_RULE}`);
  expect(instructionsFor("host_ops")).not.toContain(PM_HOST_MATTERS_RULE);
});

test("Flow Lite: coder runs lint, affected tests with snapshots and deps before every delivery", () => {
  const body = instructionsFor("coder");
  for (const phrase of [
    "每次交付前必须跑 `pnpm lint`（biome）",
    "受影响包的测试（含快照：有变化时用 `-u` 更新并逐条核对差异只来自本次改动）",
    "`pnpm check:deps`",
    "命令和结果写进 `test_results`",
    "首次交付前也先预检一次",
    "不修改 `docs/development-plan.md` 正文，除非卡片明确要求",
  ])
    expect(body).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    if (role !== "coder" && role !== "frontend_engineer")
      expect(instructionsFor(role), role).not.toContain(
        "每次交付前必须跑 `pnpm lint`",
      );
});

test("C-370 PM instructions document explicit dependencies without granting work-item PM scheduling", () => {
  const prompt = corePromptFor("pm");
  for (const text of [
    "depends_on_cards",
    "传 [] 清空",
    "wait_for_dependencies=true",
    "early_start=true",
    "dependency_reason",
    "工作项 PM 不因此获得后台排期权限",
    "不自动追随替代卡",
  ])
    expect(prompt).toContain(text);
});

test("frontend engineering preserves coder permissions and adds evidenced UI delivery rules", () => {
  const frontend = defaultRoleDefinition("frontend_engineer", launch);
  const coder = defaultRoleDefinition("coder", launch);
  expect(frontend).toMatchObject({
    kind: "produce",
    worktree: "write",
    capabilities: ["produce", "browser"],
  });
  expect(frontend.allowed_tools).toEqual(coder.allowed_tools);
  expect(validateRole(frontend).ok).toBe(true);
  expect(frontend.allowed_tools).not.toContain("submit_review");
  for (const phrase of [
    "docs/design/ui-guidelines.md",
    "apps/web/src/components/ui/README.md",
    "骨架共用组件和 components/ui",
    "不新增页面 CSS",
    "不加解释性、提示性的说明小字",
    "改动外观前后都用无头浏览器截图",
    "1440/390 × 亮/暗",
    "同宽同主题的并排截图",
    "关键测量",
    "check-ui",
    "pnpm --filter @cardigan/web test:ui-snapshots",
    "基准图只能在界面卡明确授权下更新",
    "逐张说明差异原因",
    "界面验收清单",
    "通过/不通过/未核",
    "submit_delivery.attachments",
    "request_check",
    "不得打开生产 Workbench",
    "每次交付前必须跑 `pnpm lint`",
    "最新的基线分支",
    "不 push",
  ])
    expect(frontend.instructions).toContain(phrase);
  for (const phrase of [
    "界面验收清单",
    "逐条",
    "通过/不通过/未核",
    "测量值或差异像素数",
    "基准截图",
    "不能只给总体印象",
  ])
    expect(instructionsFor("design_director")).toContain(phrase);
});

test("MC-2 frontend machine requirements are separate from permission capabilities", () => {
  const launch = { harness: "codex" as const, launch_profile_ref: "fixture" };
  for (const id of ["frontend_engineer", "design_director"] as const) {
    const role = defaultRoleDefinition(id, launch);
    expect(role.required_capabilities).toEqual(["browser.chromium"]);
    expect(role.capabilities).not.toContain("browser.chromium");
  }
  expect(defaultRoleDefinition("coder", launch).required_capabilities).toEqual(
    [],
  );
});

test("UI producers and design directors use the same state and save guideline", () => {
  for (const role of ["frontend_engineer", "design_director"] as const) {
    const rules = instructionsFor(role);
    for (const phrase of [
      "状态与保存",
      "无写入",
      "docs/design/ui-guidelines.md 的“设置类写入的默认做法”",
      "设计总监",
      "实现验收",
    ])
      expect(rules).toContain(phrase);
  }
});

test("PM planning splits UI framework from complex writes without splitting ordinary UI", () => {
  const planning = corePromptFor("pm")
    .split("## 拆卡和派活")[1]
    ?.split("## ")[0];
  for (const requirement of [
    "页面框架／布局和复杂写入交互",
    "先合并的框架卡（is_ui_framework=true）",
    "只需要框架的后续卡只依赖框架卡",
    "普通界面卡不要求拆分",
  ])
    expect(planning).toContain(requirement);
});

test.each(["coder", "reviewer", "tester"] as const)(
  "%s states the self-test limit",
  (role) => {
    expect(instructionsFor(role)).toContain(
      "不超过主机限流配置的上限（启动时已强制）",
    );
    expect(instructionsFor(role)).not.toMatch(/\d+ 个 worker/);
    expect(instructionsFor(role)).toContain("不要设法绕过");
  },
);

test("C-676: every default role, and a project role built on one, writes full numbers across projects", () => {
  const rule = (prompt: string) =>
    prompt
      .split("\n")
      .find((line) => line.startsWith("- 编号：") && line.includes("SEN-C-34"));
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]) {
    const line = rule(corePromptFor(role, "显示名"));
    expect(line, role).toContain("给所有者的消息、交人的待办和拍板说明");
    expect(line, role).toContain("`project_code`");
  }
  // C-613 overlays keep instructions only; the shared rule joins at launch.
  const overlay = composeRoleOverlay(defaultRoleDefinition("coder", launch), {
    append_instructions: "项目定制：只改 game/ 目录。",
    extra_tools: [],
    removed_tools: [],
  });
  expect(rule(composeRolePrompt(overlay.instructions))).toBe(
    rule(corePromptFor("coder")),
  );
});

test("C-753: PM learns when to declare an owner-required decision; other roles do not", () => {
  const pm = corePromptFor("pm");
  const section = pm.slice(
    pm.indexOf("## 交人边界（Flow Lite）"),
    pm.indexOf("## 核实（两个上下文都要遵守）"),
  );
  expect(section).toContain(`- ${PM_OWNER_REQUIRED_RULE}`);
  for (const phrase of [
    "`owner_required`",
    "所有者看图确认、对外发布",
    "项目规则条目、验收标准或所有者原话的引用",
    "只有 PM Office 和 PM Ops 能声明",
    "近 7 天的条数和依据",
    "普通功能细节、数值和界面文字仍按类别授权处理",
  ])
    expect(PM_OWNER_REQUIRED_RULE).toContain(phrase);
  for (const role of Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[])
    if (role !== "pm")
      expect(corePromptFor(role), role).not.toContain(PM_OWNER_REQUIRED_RULE);
});

test("C-844 coder, frontend_engineer and tester may not start an emulator or connect a device without one in the environment", () => {
  for (const role of ["coder", "frontend_engineer", "tester"] as const)
    expect(corePromptFor(role)).toContain(NO_DEVICE_EMULATOR_RULE);
  expect(NO_DEVICE_EMULATOR_RULE).toContain("CARDIGAN_EMULATOR_PORT");
  expect(NO_DEVICE_EMULATOR_RULE).toContain("CARDIGAN_DEVICE_SERIAL");
  expect(NO_DEVICE_EMULATOR_RULE).toContain("android.any");
  for (const role of ["pm", "reviewer", "host_ops"] as const)
    expect(corePromptFor(role)).not.toContain(NO_DEVICE_EMULATOR_RULE);
});
