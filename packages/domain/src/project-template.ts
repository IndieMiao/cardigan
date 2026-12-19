import { attempt, ensure } from "./commands/core.js";
import { type RoleDefinition, validateRole } from "./commands/role.js";
import { validateCardTemplate } from "./commands/templates.js";
import { type Result, validationFailed } from "./errors.js";
import { validFlowVersion } from "./flow.js";
import { type Harness, isHarness } from "./harness.js";
import {
  type ProjectPreferences,
  STORY_TEMPLATE_ID,
  validAutoSecurityPaths,
  validContextPercentage,
  validHumanCardTemplateId,
  validMergeConfirmSnoozeMaxMinutes,
  validMergeConfirmStallMinutes,
  validMergePathList,
  validMergeShadowPolicy,
  validReviewMaxRounds,
  validSystemReminderPolicy,
} from "./preferences.js";
import { validSharedFilesAccess } from "./shared-files.js";
import { validRoleRulePaths } from "./system-review-limit.js";
import {
  builtinCardTemplateVersions,
  type CardTemplateDefinition,
} from "./templates.js";

/**
 * C-1039: a project template is the whole default setup of a new project,
 * saved in versions: roles, the non-authorization preferences (with the
 * high-risk and security paths), the custom card templates and the ones people
 * may open, the six commands of the check workflow and the default machines.
 * Applying a version copies its values into the project; a later version never
 * reaches a project created before it.
 */

/** Steps of docs/templates/cardigan-check.yml whose `run` a project chooses. */
export const PROJECT_TEMPLATE_CHECK_STEPS = [
  "install",
  "build",
  "test",
  "lint",
  "deps",
  "e2e",
] as const;
export type ProjectTemplateCheckStep =
  (typeof PROJECT_TEMPLATE_CHECK_STEPS)[number];

/**
 * Every preference, classified. `authorization` never enters a template: a
 * new project keeps the default until the human sets it (category
 * authorizations, automatic and PM-confirmed merges, delegated raises, PM's
 * messages to the owner). `project` is set per project, never by a template.
 * The `satisfies` clause makes a preference added later fail to compile until
 * it is classified here.
 */
export const PROJECT_TEMPLATE_PREFERENCES = {
  id: "project",
  board_collapsed_lanes: "project",
  // Carried in the card template section.
  human_card_templates: "project",
  machine_preference: "template",
  cross_card_read: "template",
  shared_files_access: "template",
  system_merge_shadow: "template",
  system_auto_assign_verifiers: "template",
  system_reminders: "template",
  system_reminder_policy: "template",
  context_handoff_remaining_pct: "template",
  context_restart_remaining_pct: "template",
  merge_confirm_stall_after_minutes: "template",
  merge_confirm_snooze_default_minutes: "template",
  merge_confirm_snooze_max_minutes: "template",
  review_max_rounds: "template",
  independent_review_max_rounds: "template",
  tick_profile: "template",
  flow_version: "template",
  high_risk_paths: "template",
  auto_security_paths: "template",
  role_rule_paths: "template",
  system_merge_shadow_policy: "template",
  decision_delegation: "authorization",
  auto_merge: "authorization",
  auto_merge_after_minutes: "authorization",
  auto_merge_paused: "authorization",
  pm_merge_confirmation: "authorization",
  pm_confirm_role_rule_implementations: "authorization",
  pm_confirm_human_decided_merges: "authorization",
  enable_reviewer_browser: "authorization",
  independent_review_limit_delegation: "authorization",
  independent_review_limit_delegation_max: "authorization",
  system_review_limit_raise: "authorization",
  system_review_limit_max_raises: "authorization",
  pm_owner_messages: "authorization",
} as const satisfies {
  readonly [K in keyof Required<ProjectPreferences>]:
    | "template"
    | "authorization"
    | "project";
};
type Classes = typeof PROJECT_TEMPLATE_PREFERENCES;
export type ProjectTemplatePreferenceKey = {
  [K in keyof Classes]: Classes[K] extends "template" ? K : never;
}[keyof Classes];
export type ProjectTemplatePreferences = Partial<
  Pick<ProjectPreferences, ProjectTemplatePreferenceKey>
>;
export const PROJECT_TEMPLATE_PREFERENCE_KEYS = Object.entries(
  PROJECT_TEMPLATE_PREFERENCES,
)
  .filter(([, how]) => how === "template")
  .map(([key]) => key) as readonly ProjectTemplatePreferenceKey[];
export const PROJECT_TEMPLATE_AUTHORIZATION_KEYS = Object.entries(
  PROJECT_TEMPLATE_PREFERENCES,
)
  .filter(([, how]) => how === "authorization")
  .map(([key]) => key) as readonly (keyof ProjectPreferences)[];

const isBoolean = (value: unknown) => typeof value === "boolean";
const machineId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
const machineList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.every(machineId) &&
  new Set(value).size === value.length;

/** The same rules as `setProjectPreferences`, checked before a version is saved. */
const PREFERENCE_RULES: {
  readonly [K in ProjectTemplatePreferenceKey]: readonly [
    (value: unknown) => boolean,
    string,
  ];
} = {
  machine_preference: [machineList, "机器偏好须为不重复的机器编号数组"],
  cross_card_read: [isBoolean, "cross_card_read 须为布尔值"],
  shared_files_access: [
    validSharedFilesAccess,
    "shared_files_access 须为 角色→read_write|read|none 的映射",
  ],
  system_merge_shadow: [isBoolean, "system_merge_shadow 须为布尔值"],
  system_auto_assign_verifiers: [
    isBoolean,
    "system_auto_assign_verifiers 须为布尔值",
  ],
  system_reminders: [isBoolean, "system_reminders 须为布尔值"],
  system_reminder_policy: [
    validSystemReminderPolicy,
    "催办配置须完整填写，或为 null",
  ],
  context_handoff_remaining_pct: [
    validContextPercentage,
    "上下文剩余比例须大于 0 且小于 100",
  ],
  context_restart_remaining_pct: [
    validContextPercentage,
    "上下文剩余比例须大于 0 且小于 100",
  ],
  merge_confirm_stall_after_minutes: [
    validMergeConfirmStallMinutes,
    "合并确认停留告警时间须为 1 到 1440 的整数分钟",
  ],
  merge_confirm_snooze_default_minutes: [
    validMergeConfirmStallMinutes,
    "合并确认默认暂缓时长须为 1 到 1440 的整数分钟",
  ],
  merge_confirm_snooze_max_minutes: [
    validMergeConfirmSnoozeMaxMinutes,
    "合并确认最长暂缓时长须为 60 到 10080 的整数分钟",
  ],
  review_max_rounds: [validReviewMaxRounds, "审核轮数上限不合法"],
  independent_review_max_rounds: [validReviewMaxRounds, "审核轮数上限不合法"],
  tick_profile: [isBoolean, "tick_profile 须为布尔值"],
  flow_version: [validFlowVersion, "流程版本不合法"],
  high_risk_paths: [validMergePathList, "高危路径须为仓库路径模式"],
  auto_security_paths: [
    validAutoSecurityPaths,
    "安全路径须为仓库路径模式，且必须包含 .github/**",
  ],
  role_rule_paths: [validRoleRulePaths, "角色规则路径不合法"],
  system_merge_shadow_policy: [
    validMergeShadowPolicy,
    "影子路径配置须包含角色规则和发布清单路径",
  ],
};

export type ProjectTemplateRole =
  | {
      readonly role_id: string;
      /** The current default role pack's role, with this host's launch profile. */
      readonly source: "default_pack";
      readonly harness: Harness;
      readonly launch_profile_ref: string;
    }
  | {
      readonly role_id: string;
      /** A full role definition, e.g. saved from a project's role version. */
      readonly source: "definition";
      readonly definition: RoleDefinition;
      readonly origin?: {
        readonly project_id: string;
        readonly version: number;
      };
    };

export interface ProjectTemplateContent {
  readonly name: string;
  readonly description: string;
  readonly roles: readonly ProjectTemplateRole[];
  readonly preferences: ProjectTemplatePreferences;
  readonly card_templates: {
    /** Custom card templates registered and active in a new project. */
    readonly custom: readonly CardTemplateDefinition[];
    /** Templates people may open cards from; always includes `story`. */
    readonly human: readonly string[];
  };
  readonly check_commands: Readonly<Record<ProjectTemplateCheckStep, string>>;
  /** Machines a new project starts with; remote ones are added later. */
  readonly machines: readonly string[];
}

export const PROJECT_TEMPLATE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export function validProjectTemplateId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    PROJECT_TEMPLATE_ID_PATTERN.test(value)
  );
}

const TOP_LEVEL = [
  "name",
  "description",
  "roles",
  "preferences",
  "card_templates",
  "check_commands",
  "machines",
];
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validate and normalize a template version. Unknown fields are refused, so a
 * file cannot smuggle an authorization preference or lifecycle metadata in.
 */
export function validateProjectTemplateContent(
  value: unknown,
): Result<ProjectTemplateContent> {
  return attempt(() => {
    ensure(record(value), "validation_failed", "项目模板内容须为对象");
    const extra = Object.keys(value).filter((key) => !TOP_LEVEL.includes(key));
    ensure(
      extra.length === 0,
      "validation_failed",
      `项目模板不认识这些字段：${extra.join("、")}`,
    );
    const name = value.name;
    ensure(
      typeof name === "string" && name.trim() !== "" && name.length <= 80,
      "validation_failed",
      "模板名称须为 1 到 80 个字符",
    );
    const description = value.description ?? "";
    ensure(
      typeof description === "string" && description.length <= 2000,
      "validation_failed",
      "模板说明须为不超过 2000 个字符的文字",
    );
    return {
      name: name.trim(),
      description,
      roles: templateRoles(value.roles),
      preferences: templatePreferences(value.preferences ?? {}),
      card_templates: cardTemplates(value.card_templates),
      check_commands: checkCommands(value.check_commands),
      machines: machines(value.machines),
    };
  });
}

function templateRoles(value: unknown): ProjectTemplateRole[] {
  ensure(Array.isArray(value), "validation_failed", "roles 须为数组");
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    ensure(record(entry), "validation_failed", "roles 的每一项须为对象");
    const id = entry.role_id;
    ensure(
      typeof id === "string" && /^[a-z0-9][a-z0-9._-]*$/u.test(id),
      "validation_failed",
      `角色编号不合法：${JSON.stringify(id)}`,
    );
    ensure(!seen.has(id), "validation_failed", `角色 ${id} 重复`);
    seen.add(id);
    if (entry.source === "default_pack") {
      ensure(
        Object.keys(entry).every((key) =>
          ["role_id", "source", "harness", "launch_profile_ref"].includes(key),
        ),
        "validation_failed",
        `角色 ${id}：默认角色包引用只能写 harness 和 launch_profile_ref`,
      );
      ensure(
        isHarness(entry.harness),
        "validation_failed",
        `角色 ${id}：Harness 不合法`,
      );
      const launch = entry.launch_profile_ref;
      ensure(
        typeof launch === "string" && launch.trim() !== "",
        "validation_failed",
        `角色 ${id}：须写 launch_profile_ref`,
      );
      return {
        role_id: id,
        source: "default_pack",
        harness: entry.harness,
        launch_profile_ref: launch,
      };
    }
    ensure(
      entry.source === "definition",
      "validation_failed",
      `角色 ${id}：source 须为 default_pack 或 definition`,
    );
    ensure(
      Object.keys(entry).every((key) =>
        ["role_id", "source", "definition", "origin"].includes(key),
      ),
      "validation_failed",
      `角色 ${id}：完整定义只能写 definition 和 origin`,
    );
    ensure(
      record(entry.definition),
      "validation_failed",
      `角色 ${id}：须写 definition`,
    );
    const { version: _v, status: _s, ...rest } = entry.definition;
    const definition = rest as unknown as RoleDefinition;
    ensure(
      definition.role_id === id,
      "validation_failed",
      `角色 ${id}：definition.role_id 须与 role_id 一致`,
    );
    const checked = validateRole(definition);
    ensure(
      checked.ok,
      "validation_failed",
      checked.ok ? "" : `角色 ${id}：${checked.error.message}`,
    );
    const origin = entry.origin;
    ensure(
      origin === undefined ||
        (record(origin) &&
          typeof origin.project_id === "string" &&
          Number.isSafeInteger(origin.version) &&
          Number(origin.version) >= 1 &&
          Object.keys(origin).length === 2),
      "validation_failed",
      `角色 ${id}：origin 须为 {project_id, version}`,
    );
    return {
      role_id: id,
      source: "definition",
      definition: checked.value,
      ...(origin === undefined
        ? {}
        : {
            origin: {
              project_id: String(origin.project_id),
              version: Number(origin.version),
            },
          }),
    };
  });
}

function templatePreferences(value: unknown): ProjectTemplatePreferences {
  ensure(record(value), "validation_failed", "preferences 须为对象");
  const out: Record<string, unknown> = {};
  for (const [key, setting] of Object.entries(value)) {
    if (setting === undefined) continue;
    const how = (PROJECT_TEMPLATE_PREFERENCES as Record<string, string>)[key];
    ensure(
      how !== "authorization",
      "validation_failed",
      `授权类偏好不进项目模板：${key}`,
    );
    ensure(
      how === "template",
      "validation_failed",
      key === "human_card_templates"
        ? "人可开的卡片模板写在 card_templates.human"
        : `项目模板不认识这个偏好：${key}`,
    );
    const [valid, message] =
      PREFERENCE_RULES[key as ProjectTemplatePreferenceKey];
    ensure(valid(setting), "validation_failed", `${key}：${message}`);
    out[key] = setting;
  }
  const p = out as ProjectTemplatePreferences;
  const handoff = p.context_handoff_remaining_pct ?? 20;
  const restart = p.context_restart_remaining_pct ?? 15;
  ensure(
    restart < handoff,
    "validation_failed",
    "换会话比例必须小于交接提醒比例",
  );
  ensure(
    (p.flow_version ?? 1) < 4 ||
      validMergePathList(p.system_merge_shadow_policy?.release_paths),
    "validation_failed",
    "流程版本 4 及以上须同时写 system_merge_shadow_policy 的发布路径（可为空数组）",
  );
  return p;
}

function cardTemplates(
  value: unknown,
): ProjectTemplateContent["card_templates"] {
  const v = value ?? {};
  ensure(record(v), "validation_failed", "card_templates 须为对象");
  ensure(
    Object.keys(v).every((key) => ["custom", "human"].includes(key)),
    "validation_failed",
    "card_templates 只能写 custom 和 human",
  );
  const custom = v.custom ?? [];
  ensure(
    Array.isArray(custom) && custom.every(record),
    "validation_failed",
    "card_templates.custom 须为卡片模板定义数组",
  );
  const ids = custom.map((t) => t.id);
  ensure(
    ids.every((id) => typeof id === "string") &&
      new Set(ids).size === ids.length,
    "validation_failed",
    "自定义卡片模板编号须为不重复的文字",
  );
  const builtin = ids.filter((id) =>
    builtinCardTemplateVersions.some((t) => t.id === id),
  );
  ensure(
    builtin.length === 0,
    "validation_failed",
    `内置卡片模板随流程版本提供，不写进 custom：${builtin.join("、")}`,
  );
  const human = v.human ?? [STORY_TEMPLATE_ID];
  ensure(
    Array.isArray(human) &&
      human.every(validHumanCardTemplateId) &&
      new Set(human).size === human.length,
    "validation_failed",
    "card_templates.human 须为不重复的卡片模板编号",
  );
  return {
    custom: custom as unknown as CardTemplateDefinition[],
    human: human.includes(STORY_TEMPLATE_ID)
      ? human
      : [STORY_TEMPLATE_ID, ...human],
  };
}

function checkCommands(
  value: unknown,
): Readonly<Record<ProjectTemplateCheckStep, string>> {
  ensure(record(value), "validation_failed", "check_commands 须为对象");
  const extra = Object.keys(value).filter(
    (key) => !(PROJECT_TEMPLATE_CHECK_STEPS as readonly string[]).includes(key),
  );
  ensure(
    extra.length === 0,
    "validation_failed",
    `检查工作流只有 ${PROJECT_TEMPLATE_CHECK_STEPS.join("/")} 六步，不认识：${extra.join("、")}`,
  );
  return Object.fromEntries(
    PROJECT_TEMPLATE_CHECK_STEPS.map((step) => {
      const command = value[step];
      ensure(
        typeof command === "string" &&
          command.trim() !== "" &&
          command.length <= 2000 &&
          !command.includes("\u0000"),
        "validation_failed",
        `检查命令 ${step} 须为非空文字（用不上写 'true'）`,
      );
      return [step, command];
    }),
  ) as Record<ProjectTemplateCheckStep, string>;
}

function machines(value: unknown): readonly string[] {
  ensure(
    machineList(value) && value.length > 0,
    "validation_failed",
    "machines 须为不重复的机器编号数组，至少一台",
  );
  return [...value];
}

/**
 * Custom card templates may only name roles the template brings (with the
 * default-pack roles resolved by the host).
 */
export function validateProjectTemplateCardTemplates(
  custom: readonly CardTemplateDefinition[],
  roles: readonly RoleDefinition[],
): Result<void> {
  const references = roles.map((role) => ({
    role_id: role.role_id,
    role_version: 1,
    allowed_tools: role.allowed_tools,
    capabilities: role.capabilities,
    status: "active" as const,
  }));
  for (const definition of custom) {
    const result = attempt(() => validateCardTemplate(definition, references));
    if (!result.ok)
      return validationFailed(
        `卡片模板 ${definition.id}：${result.error.message}`,
      );
  }
  return { ok: true, value: undefined };
}
