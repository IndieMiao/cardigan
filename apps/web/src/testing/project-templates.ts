import type {
  CardiganClient,
  ProjectTemplateContent,
  ProjectTemplateDetail,
  ProjectTemplateRole,
  ProjectTemplateVersionView,
} from "../api.js";
import { ApiError } from "../api.js";

/**
 * C-1044: an in-memory stand-in for the project templates API (tests and
 * the screenshot fixture): the built-in “通用” template, the three ways to
 * create, edit as the next version with the stale-version refusal, and on/off
 * with the new-project choices. Synthetic values only.
 */

export const DEFAULT_ROLES: readonly ProjectTemplateRole[] = [
  {
    role_id: "coder",
    source: "default_pack",
    harness: "codex",
    launch_profile_ref: "codex-astra",
  },
  {
    role_id: "reviewer",
    source: "default_pack",
    harness: "claude-code",
    launch_profile_ref: "claude-opus",
  },
  {
    role_id: "pm",
    source: "default_pack",
    harness: "claude-code",
    launch_profile_ref: "claude-opus",
  },
  {
    role_id: "frontend_engineer",
    source: "default_pack",
    harness: "codex",
    launch_profile_ref: "codex-astra",
  },
];

export const GENERAL_CONTENT: ProjectTemplateContent = {
  name: "通用",
  description: "默认角色包、Flow Lite 推荐的流程偏好和通用的高危路径",
  roles: DEFAULT_ROLES.slice(0, 3),
  preferences: {
    flow_version: 5,
    review_max_rounds: 5,
    independent_review_max_rounds: 3,
    high_risk_paths: [".github/**", "deploy/**", "infra/**", "migrations/**"],
    auto_security_paths: [".github/**", "deploy/**", "infra/**"],
    system_merge_shadow_policy: { role_rule_paths: [], release_paths: [] },
  },
  card_templates: { custom: [], human: ["story"] },
  check_commands: {
    install: "pnpm install --frozen-lockfile",
    build: "pnpm build",
    test: "pnpm test",
    lint: "pnpm lint",
    deps: "true",
    e2e: "true",
  },
  machines: ["local"],
};

const BLANK: ProjectTemplateContent = {
  name: "",
  description: "",
  roles: [],
  preferences: {},
  card_templates: { custom: [], human: ["story"] },
  check_commands: {
    install: "true",
    build: "true",
    test: "true",
    lint: "true",
    deps: "true",
    e2e: "true",
  },
  machines: ["local"],
};

interface Entry {
  status: "active" | "inactive";
  projects: string[];
  versions: ProjectTemplateVersionView[];
}

export function projectTemplatesApi(
  now: () => string = () => "2026-01-01T00:00:00.000Z",
): Pick<
  Required<CardiganClient>,
  | "projectTemplates"
  | "projectTemplate"
  | "projectTemplateChoices"
  | "createProjectTemplate"
  | "updateProjectTemplate"
  | "setProjectTemplateActive"
> & { readonly entries: Map<string, Entry> } {
  const entries = new Map<string, Entry>([
    [
      "general",
      {
        status: "active",
        projects: ["p-1"],
        versions: [
          {
            template_id: "general",
            version: 1,
            content: GENERAL_CONTENT,
            origin: { kind: "builtin" },
            created_at: null,
            created_by: "system",
          },
        ],
      },
    ],
  ]);
  const detail = (id: string): ProjectTemplateDetail => {
    const entry = entries.get(id);
    if (!entry) throw new ApiError(404, "not_found", `项目模板 ${id} 不存在`);
    const latest = entry.versions.at(-1) as ProjectTemplateVersionView;
    return structuredClone({
      id,
      name: latest.content.name,
      builtin: id === "general",
      version: latest.version,
      status: entry.status,
      projects: entry.projects,
      updated_at: latest.created_at,
      versions: entry.versions,
    });
  };
  const summaries = () =>
    [...entries.keys()].map((id) => {
      const { versions: _v, ...summary } = detail(id);
      return summary;
    });
  const refuse = (message: string) =>
    new ApiError(409, "project_template_rejected", message);
  return {
    entries,
    projectTemplates: async () => ({
      templates: summaries(),
      default_roles: DEFAULT_ROLES,
      harnesses: ["claude-code", "codex", "pi"],
    }),
    projectTemplate: async (id) => detail(id),
    projectTemplateChoices: async () => ({
      templates: summaries().filter((t) => t.status === "active"),
    }),
    createProjectTemplate: async ({ id, name, source }) => {
      if (entries.has(id)) throw refuse(`项目模板 ${id} 已存在`);
      let content: ProjectTemplateContent;
      if (source.kind === "template") {
        const from = entries
          .get(source.id)
          ?.versions.find((v) => v.version === (source.version ?? 1));
        if (!from) throw refuse(`项目模板 ${source.id} 不存在`);
        content = { ...from.content, name: `${from.content.name}（副本）` };
      } else if (source.kind === "project")
        content = {
          ...GENERAL_CONTENT,
          name: `${source.project_id} 的配置`,
          description: "",
        };
      else content = { ...BLANK, name: id };
      entries.set(id, {
        status: "active",
        projects: [],
        versions: [
          {
            template_id: id,
            version: 1,
            content: { ...content, ...(name ? { name } : {}) },
            origin:
              source.kind === "template"
                ? {
                    kind: "template",
                    template_id: source.id,
                    version: source.version ?? 1,
                  }
                : source.kind === "project"
                  ? { kind: "project", project_id: source.project_id }
                  : { kind: "blank" },
            created_at: now(),
            created_by: "human:M-1",
          },
        ],
      });
      return {
        template: detail(id),
        notes:
          source.kind === "project"
            ? ["基线的检查工作流里没读到这几步，沿用通用命令：e2e"]
            : [],
      };
    },
    updateProjectTemplate: async (id, content, expected) => {
      if (id === "general") throw refuse("内置模板不能修改，请先复制成新模板");
      const entry = entries.get(id);
      if (!entry) throw refuse(`项目模板 ${id} 不存在`);
      const current = entry.versions.length;
      if (expected !== current)
        throw refuse(
          `项目模板 ${id} 已有新版本 ${current}，请在它的基础上修改`,
        );
      if (!content.machines.length)
        throw refuse("machines 须为不重复的机器编号数组，至少一台");
      entry.versions.push({
        template_id: id,
        version: current + 1,
        content: structuredClone(content),
        origin: { kind: "edit" },
        created_at: now(),
        created_by: "human:M-1",
      });
      return detail(id);
    },
    setProjectTemplateActive: async (id, active) => {
      if (id === "general") throw refuse("内置模板始终启用");
      const entry = entries.get(id);
      if (!entry) throw refuse(`项目模板 ${id} 不存在`);
      entry.status = active ? "active" : "inactive";
      return detail(id);
    },
  };
}
