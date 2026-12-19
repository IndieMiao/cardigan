import { describe, expect, test } from "vitest";
import {
  developmentCardTemplate,
  PROJECT_TEMPLATE_AUTHORIZATION_KEYS,
  PROJECT_TEMPLATE_PREFERENCE_KEYS,
  PROJECT_TEMPLATE_PREFERENCES,
  type RoleDefinition,
  validateProjectTemplateCardTemplates,
  validateProjectTemplateContent,
  validProjectTemplateId,
} from "./index.js";

const commands = {
  install: "pnpm install",
  build: "pnpm build",
  test: "pnpm test",
  lint: "pnpm lint",
  deps: "true",
  e2e: "true",
};
const base = {
  name: "网站",
  roles: [],
  preferences: {},
  check_commands: commands,
  machines: ["local"],
};
const coder: RoleDefinition = {
  role_id: "coder",
  display_name: "coder",
  kind: "produce",
  instructions: "写代码。",
  harness: "codex",
  launch_profile_ref: "codex-astra",
  allowed_tools: ["submit_delivery"],
  capabilities: ["produce"],
  abilities: [],
  worktree: "write",
  required_machine_tags: [],
};
const error = (value: unknown) => {
  const result = validateProjectTemplateContent(value);
  return result.ok ? undefined : result.error.message;
};

describe("project template preferences", () => {
  test("authorization preferences are exactly the human's authorizations and never template keys", () => {
    expect([...PROJECT_TEMPLATE_AUTHORIZATION_KEYS].sort()).toEqual(
      [
        "decision_delegation",
        "auto_merge",
        "auto_merge_after_minutes",
        "auto_merge_paused",
        "pm_merge_confirmation",
        "pm_confirm_role_rule_implementations",
        "pm_confirm_human_decided_merges",
        "enable_reviewer_browser",
        "independent_review_limit_delegation",
        "independent_review_limit_delegation_max",
        "system_review_limit_raise",
        "system_review_limit_max_raises",
        "pm_owner_messages",
      ].sort(),
    );
    for (const key of PROJECT_TEMPLATE_AUTHORIZATION_KEYS) {
      expect(PROJECT_TEMPLATE_PREFERENCE_KEYS).not.toContain(key);
      expect(error({ ...base, preferences: { [key]: true } })).toBe(
        `授权类偏好不进项目模板：${key}`,
      );
    }
    // Paths and the flow version travel with the template.
    for (const key of [
      "flow_version",
      "high_risk_paths",
      "auto_security_paths",
      "system_merge_shadow_policy",
      "review_max_rounds",
    ])
      expect(PROJECT_TEMPLATE_PREFERENCES).toHaveProperty(key, "template");
  });

  test("template preferences are checked with the project preference rules", () => {
    const ok = validateProjectTemplateContent({
      ...base,
      preferences: {
        flow_version: 5,
        system_merge_shadow_policy: { role_rule_paths: [], release_paths: [] },
        high_risk_paths: ["deploy/**"],
        auto_security_paths: [".github/**"],
        review_max_rounds: 6,
      },
    });
    expect(ok.ok).toBe(true);
    for (const [preferences, message] of [
      [{ flow_version: 5 }, "须同时写 system_merge_shadow_policy"],
      [{ flow_version: 9 }, "流程版本不合法"],
      [{ auto_security_paths: ["deploy/**"] }, "必须包含 .github/**"],
      [{ high_risk_paths: ["../x"] }, "高危路径"],
      [{ review_max_rounds: 0 }, "审核轮数上限不合法"],
      [
        {
          context_handoff_remaining_pct: 10,
          context_restart_remaining_pct: 12,
        },
        "换会话比例必须小于交接提醒比例",
      ],
      [{ human_card_templates: ["dev"] }, "card_templates.human"],
      [{ colour: "red" }, "项目模板不认识这个偏好：colour"],
    ] as const)
      expect(error({ ...base, preferences })).toContain(message);
  });
});

describe("project template content", () => {
  test("a minimal template is normalized; story is always open to people", () => {
    const result = validateProjectTemplateContent({
      ...base,
      name: "  网站 ",
      card_templates: { human: ["dev"] },
    });
    expect(result).toEqual({
      ok: true,
      value: {
        ...base,
        name: "网站",
        description: "",
        card_templates: { custom: [], human: ["story", "dev"] },
      },
    });
  });

  test("unknown fields, bad names, steps and machines are refused", () => {
    for (const [value, message] of [
      [{ ...base, owner: "x" }, "不认识这些字段：owner"],
      [{ ...base, name: "" }, "模板名称"],
      [
        { ...base, check_commands: { ...commands, deploy: "x" } },
        "不认识：deploy",
      ],
      [{ ...base, check_commands: { ...commands, e2e: "" } }, "e2e"],
      [{ ...base, machines: [] }, "machines"],
      [{ ...base, machines: ["local", "local"] }, "machines"],
      [
        { ...base, card_templates: { custom: [{ id: "dev" }] } },
        "内置卡片模板随流程版本提供",
      ],
    ] as const)
      expect(error(value)).toContain(message);
  });

  test("roles are default-pack references or full definitions", () => {
    const result = validateProjectTemplateContent({
      ...base,
      roles: [
        {
          role_id: "pm",
          source: "default_pack",
          harness: "claude-code",
          launch_profile_ref: "claude-opus",
        },
        {
          role_id: "coder",
          source: "definition",
          definition: { ...coder, version: 4, status: "active" },
          origin: { project_id: "web", version: 4 },
        },
      ],
    });
    if (!result.ok) throw new Error(result.error.message);
    // Lifecycle fields of the source version are not part of a template.
    expect(result.value.roles[1]).toMatchObject({
      definition: { role_id: "coder" },
    });
    expect(
      (result.value.roles[1] as { definition: object }).definition,
    ).not.toHaveProperty("version");
    for (const [roles, message] of [
      [
        [{ role_id: "pm", source: "default_pack", harness: "x" }],
        "Harness 不合法",
      ],
      [
        [
          {
            role_id: "pm",
            source: "default_pack",
            harness: "codex",
            launch_profile_ref: "p",
            allowed_tools: ["record_decision"],
          },
        ],
        "只能写 harness 和 launch_profile_ref",
      ],
      [
        [{ role_id: "dev", source: "definition", definition: coder }],
        "须与 role_id 一致",
      ],
      [
        [
          {
            role_id: "coder",
            source: "definition",
            definition: { ...coder, harness: "nope" },
          },
        ],
        "角色 coder：Harness 不合法",
      ],
      [
        [
          { role_id: "coder", source: "definition", definition: coder },
          { role_id: "coder", source: "definition", definition: coder },
        ],
        "角色 coder 重复",
      ],
    ] as const)
      expect(error({ ...base, roles })).toContain(message);
  });

  test("custom card templates only name roles the template brings", () => {
    const custom = [{ ...developmentCardTemplate, id: "game-dev" }];
    const missing = validateProjectTemplateCardTemplates(custom, [coder]);
    expect(missing.ok).toBe(false);
    const roles = ["reviewer", "pm"].map(
      (role_id): RoleDefinition => ({
        ...coder,
        role_id,
        kind: "verify",
        allowed_tools: ["submit_review"],
        capabilities: ["verify"],
      }),
    );
    expect(
      validateProjectTemplateCardTemplates(custom, [coder, ...roles]),
    ).toEqual({ ok: true, value: undefined });
  });

  test("template ids", () => {
    expect(validProjectTemplateId("web-app")).toBe(true);
    for (const id of ["", "Web", "a_b", "-a", "a".repeat(65)])
      expect(validProjectTemplateId(id), id).toBe(false);
  });
});
