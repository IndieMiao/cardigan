import {
  PROJECT_TEMPLATE_CHECK_STEPS,
  type ProjectTemplateCheckStep,
  type ProjectTemplatePreferenceKey,
} from "@cardigan/domain";
import type {
  ProjectTemplateContent,
  ProjectTemplateOrigin,
  ProjectTemplateRole,
} from "../api.js";

/**
 * C-1044: the project template form's draft. Common flow preferences get
 * their own fields; the rest of the template preferences travel as one JSON
 * object, path and machine lists as one item per line. The server checks the
 * result with the same domain rules as `cardigan project-template update`.
 */

export const PREFERENCE_LABELS: Readonly<
  Record<ProjectTemplatePreferenceKey, string>
> = {
  flow_version: "流程版本",
  review_max_rounds: "普通审核轮数上限",
  independent_review_max_rounds: "独立复核轮数上限",
  cross_card_read: "跨卡只读",
  system_auto_assign_verifiers: "自动指派审核",
  system_reminders: "系统催办",
  system_merge_shadow: "合并影子检查",
  tick_profile: "调度计时记录",
  context_handoff_remaining_pct: "交接提醒剩余上下文",
  context_restart_remaining_pct: "换会话剩余上下文",
  merge_confirm_stall_after_minutes: "合并确认停留告警",
  merge_confirm_snooze_default_minutes: "合并确认默认暂缓",
  merge_confirm_snooze_max_minutes: "合并确认最长暂缓",
  machine_preference: "机器偏好",
  shared_files_access: "共享文件权限",
  system_reminder_policy: "催办配置",
  system_merge_shadow_policy: "影子路径配置",
  role_rule_paths: "角色规则路径",
  high_risk_paths: "高危路径",
  auto_security_paths: "安全路径",
};

export const NUMBER_KEYS = [
  "review_max_rounds",
  "independent_review_max_rounds",
] as const;
export const SWITCH_KEYS = [
  "cross_card_read",
  "system_auto_assign_verifiers",
  "system_reminders",
  "system_merge_shadow",
] as const;
const PATH_KEYS = ["high_risk_paths", "auto_security_paths"] as const;
/** Preferences with their own field; the rest go into “其它偏好”. */
const OWN_FIELD: readonly string[] = [
  "flow_version",
  ...NUMBER_KEYS,
  ...SWITCH_KEYS,
  ...PATH_KEYS,
];
export const FLOW_VERSIONS = [1, 2, 3, 4, 5] as const;

type NumberKey = (typeof NUMBER_KEYS)[number];
type SwitchKey = (typeof SWITCH_KEYS)[number];
type PathKey = (typeof PATH_KEYS)[number];

export interface ProjectTemplateDraft {
  readonly name: string;
  readonly description: string;
  readonly roles: readonly ProjectTemplateRole[];
  /** "" leaves the preference unset (the system default applies). */
  readonly flow_version: string;
  readonly numbers: Readonly<Record<NumberKey, string>>;
  readonly switches: Readonly<Record<SwitchKey, "" | "on" | "off">>;
  /** JSON object of the remaining template preferences. */
  readonly other: string;
  /** One path per line; empty leaves it unset. */
  readonly paths: Readonly<Record<PathKey, string>>;
  readonly human: string;
  /** JSON array of custom card template definitions. */
  readonly custom: string;
  readonly check_commands: Readonly<Record<ProjectTemplateCheckStep, string>>;
  readonly machines: string;
}

export type DraftField =
  | "name"
  | "other"
  | "custom"
  | "machines"
  | NumberKey
  | ProjectTemplateCheckStep;

const lines = (values: readonly string[] | null | undefined) =>
  (values ?? []).join("\n");
const parseLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const json = (value: unknown) => JSON.stringify(value, null, 2);

export function toDraft(content: ProjectTemplateContent): ProjectTemplateDraft {
  const p = content.preferences as Record<string, unknown>;
  const other = Object.fromEntries(
    Object.entries(p).filter(([key]) => !OWN_FIELD.includes(key)),
  );
  return {
    name: content.name,
    description: content.description,
    roles: content.roles,
    flow_version: p.flow_version === undefined ? "" : String(p.flow_version),
    numbers: Object.fromEntries(
      NUMBER_KEYS.map((key) => [
        key,
        p[key] === undefined ? "" : String(p[key]),
      ]),
    ) as Record<NumberKey, string>,
    switches: Object.fromEntries(
      SWITCH_KEYS.map((key) => [
        key,
        p[key] === undefined ? "" : p[key] ? "on" : "off",
      ]),
    ) as Record<SwitchKey, "" | "on" | "off">,
    other: Object.keys(other).length ? json(other) : "",
    paths: Object.fromEntries(
      PATH_KEYS.map((key) => [key, lines(p[key] as string[] | undefined)]),
    ) as Record<PathKey, string>,
    human: lines(content.card_templates.human),
    custom: content.card_templates.custom.length
      ? json(content.card_templates.custom)
      : "",
    check_commands: { ...content.check_commands },
    machines: lines(content.machines),
  };
}

/**
 * The template content a draft stands for, or the problems to fix first.
 * Only the shape is checked here; every value rule is the server's.
 */
export function fromDraft(draft: ProjectTemplateDraft):
  | { readonly ok: true; readonly content: ProjectTemplateContent }
  | {
      readonly ok: false;
      readonly errors: Partial<Record<DraftField, string>>;
    } {
  const errors: Partial<Record<DraftField, string>> = {};
  if (!draft.name.trim()) errors.name = "请填写模板名称";
  const preferences: Record<string, unknown> = {};
  if (draft.flow_version) preferences.flow_version = Number(draft.flow_version);
  for (const key of NUMBER_KEYS) {
    const text = draft.numbers[key].trim();
    if (!text) continue;
    if (!/^[1-9][0-9]*$/u.test(text)) errors[key] = "请输入正整数";
    else preferences[key] = Number(text);
  }
  for (const key of SWITCH_KEYS) {
    const value = draft.switches[key];
    if (value) preferences[key] = value === "on";
  }
  for (const key of PATH_KEYS) {
    const paths = parseLines(draft.paths[key]);
    if (paths.length) preferences[key] = paths;
  }
  if (draft.other.trim()) {
    const other = parseJson(draft.other);
    if (
      other === undefined ||
      typeof other !== "object" ||
      other === null ||
      Array.isArray(other)
    )
      errors.other = "请填写 JSON 对象";
    else {
      const taken = Object.keys(other).filter((key) => OWN_FIELD.includes(key));
      if (taken.length)
        errors.other = `这些偏好有自己的字段，请在上方填写：${taken.join("、")}`;
      else Object.assign(preferences, other);
    }
  }
  let custom: unknown = [];
  if (draft.custom.trim()) {
    custom = parseJson(draft.custom);
    if (!Array.isArray(custom)) errors.custom = "请填写 JSON 数组";
  }
  const machines = parseLines(draft.machines);
  if (!machines.length) errors.machines = "至少填写一台机器";
  for (const step of PROJECT_TEMPLATE_CHECK_STEPS)
    if (!draft.check_commands[step].trim())
      errors[step] = "请填写命令，用不上写 true";
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    content: {
      name: draft.name.trim(),
      description: draft.description,
      roles: draft.roles,
      preferences: preferences as ProjectTemplateContent["preferences"],
      card_templates: {
        custom: custom as ProjectTemplateContent["card_templates"]["custom"],
        human: parseLines(draft.human),
      },
      check_commands: draft.check_commands,
      machines,
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A preference value as one short line. */
export function preferenceText(value: unknown): string {
  if (typeof value === "boolean") return value ? "开" : "关";
  if (value === null) return "关闭";
  if (Array.isArray(value))
    return value.length ? value.map(String).join("、") : "空";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function roleSource(role: ProjectTemplateRole): string {
  if (role.source === "default_pack") return "默认角色包";
  return role.origin
    ? `${role.origin.project_id} v${role.origin.version}`
    : "完整定义";
}
export function roleLaunch(role: ProjectTemplateRole): string {
  return role.source === "default_pack"
    ? `${role.harness} / ${role.launch_profile_ref}`
    : `${role.definition.harness} / ${role.definition.launch_profile_ref}`;
}

export function originText(origin: ProjectTemplateOrigin): string {
  switch (origin.kind) {
    case "builtin":
      return "内置";
    case "blank":
      return "空白新建";
    case "template":
      return `复制自 ${origin.template_id} v${origin.version}`;
    case "project":
      return `从项目 ${origin.project_id} 另存`;
    case "edit":
      return "编辑";
  }
}
