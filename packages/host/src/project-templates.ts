import { execFile } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  type Actor,
  builtinCardTemplateVersions,
  type CardTemplate,
  type CardTemplateDefinition,
  copyRole,
  humanCardTemplates,
  isAdminActor,
  latestCardTemplate,
  manageCardTemplate,
  PROJECT_TEMPLATE_CHECK_STEPS,
  PROJECT_TEMPLATE_PREFERENCE_KEYS,
  type ProjectId,
  type ProjectTemplateCheckStep,
  type ProjectTemplateContent,
  type ProjectTemplatePreferences,
  type ProjectTemplateRole,
  projectPreferences,
  type RoleDefinition,
  setProjectPreferences,
  validateProjectTemplateCardTemplates,
  validateProjectTemplateContent,
  validProjectTemplateId,
} from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import {
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_LAUNCH,
  type DefaultRoleId,
  defaultRoleDefinition,
  isDefaultRoleId,
} from "@cardigan/roles";
import {
  insertProjectTemplateVersion,
  listRoleVersions,
  listStoredProjectTemplates,
  type ProjectTemplateOrigin,
  persistRoleEffect,
  projectTemplateUses,
  recordProjectTemplateUse,
  type Store,
  type StoreTransactionContext,
  setStoredProjectTemplateStatus,
  storedProjectTemplate,
  storedProjectTemplateVersions,
} from "@cardigan/store";
import { parse as parseYaml } from "yaml";
import type { ProjectMergeGate } from "./merge-gate-config.js";

/**
 * C-1039: project templates — list, show, create (blank, copy of a template,
 * saved from a project), edit (every save is a new version), switch on/off,
 * and apply one version to a project. Shared by the CLI and Workbench.
 */

/** The built-in template: the default role pack and generic settings only. */
export const BUILTIN_PROJECT_TEMPLATE_ID = "general";
/** Raise when the built-in template's own values change. */
export const BUILTIN_PROJECT_TEMPLATE_VERSION = 1;

/**
 * The six `run` commands of docs/templates/cardigan-check.yml (a test keeps
 * them equal).
 */
export const GENERIC_CHECK_COMMANDS: Readonly<
  Record<ProjectTemplateCheckStep, string>
> = {
  install:
    "npm install --global corepack && corepack enable && pnpm install --frozen-lockfile",
  build: "pnpm build",
  test: "pnpm test",
  lint: "pnpm lint",
  deps: "true",
  e2e: "true",
};
const BLANK_CHECK_COMMANDS = Object.fromEntries(
  PROJECT_TEMPLATE_CHECK_STEPS.map((step) => [step, "true"]),
) as Record<ProjectTemplateCheckStep, string>;

/**
 * Generic paths only: CI, deployment, infrastructure and database
 * migrations. A project with other sensitive paths edits its own copy.
 */
export const GENERIC_HIGH_RISK_PATHS: readonly string[] = [
  ".github/**",
  "deploy/**",
  "infra/**",
  "migrations/**",
  "db/migrations/**",
];
export const GENERIC_AUTO_SECURITY_PATHS: readonly string[] = [
  ".github/**",
  "deploy/**",
  "infra/**",
];

/** Producers on Codex, everything else on Claude Code (D3 in the plan). */
function builtinLaunch(id: DefaultRoleId) {
  return (
    DEFAULT_ROLE_LAUNCH[id] ??
    (DEFAULT_ROLE_KINDS[id] === "produce"
      ? { harness: "codex" as const, launch_profile_ref: "codex-astra" }
      : { harness: "claude-code" as const, launch_profile_ref: "claude-opus" })
  );
}

export function builtinProjectTemplateContent(): ProjectTemplateContent {
  return {
    name: "通用",
    description: "默认角色包、Flow Lite 推荐的流程偏好和通用的高危路径",
    roles: (Object.keys(DEFAULT_ROLE_KINDS) as DefaultRoleId[]).map((id) => ({
      role_id: id,
      source: "default_pack",
      ...builtinLaunch(id),
    })),
    preferences: {
      flow_version: 5,
      review_max_rounds: 5,
      independent_review_max_rounds: 3,
      high_risk_paths: [...GENERIC_HIGH_RISK_PATHS],
      auto_security_paths: [...GENERIC_AUTO_SECURITY_PATHS],
      system_merge_shadow_policy: { role_rule_paths: [], release_paths: [] },
    },
    card_templates: { custom: [], human: ["story"] },
    check_commands: { ...GENERIC_CHECK_COMMANDS },
    machines: ["local"],
  };
}

export class ProjectTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectTemplateError";
  }
}

export type ProjectTemplateVersionOrigin =
  | ProjectTemplateOrigin
  | { readonly kind: "builtin" };

export interface ProjectTemplateVersion {
  readonly template_id: string;
  readonly version: number;
  readonly content: ProjectTemplateContent;
  readonly origin: ProjectTemplateVersionOrigin;
  readonly created_at: string | null;
  readonly created_by: string;
}

export interface ProjectTemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly version: number;
  readonly status: "active" | "inactive";
  /** Projects created from any version of this template. */
  readonly projects: readonly string[];
  readonly updated_at: string | null;
}

export interface ProjectTemplateDetail extends ProjectTemplateSummary {
  /** Oldest first; the last one is current. */
  readonly versions: readonly ProjectTemplateVersion[];
}

function builtinVersion(): ProjectTemplateVersion {
  return {
    template_id: BUILTIN_PROJECT_TEMPLATE_ID,
    version: BUILTIN_PROJECT_TEMPLATE_VERSION,
    content: builtinProjectTemplateContent(),
    origin: { kind: "builtin" },
    created_at: null,
    created_by: "system",
  };
}

function usesByTemplate(db: DatabaseSync): Map<string, string[]> {
  const uses = new Map<string, string[]>();
  for (const use of projectTemplateUses(db))
    uses.set(use.template_id, [
      ...(uses.get(use.template_id) ?? []),
      use.project_id,
    ]);
  return uses;
}

function listIn(db: DatabaseSync): ProjectTemplateSummary[] {
  const uses = usesByTemplate(db);
  const stored = listStoredProjectTemplates(db).map((template) => {
    const latest = storedProjectTemplateVersions(db, template.id).at(-1);
    return {
      id: template.id,
      name: latest?.content.name ?? template.id,
      builtin: false,
      version: latest?.version ?? 0,
      status: template.status,
      projects: uses.get(template.id) ?? [],
      updated_at: template.updated_at,
    };
  });
  return [
    {
      id: BUILTIN_PROJECT_TEMPLATE_ID,
      name: builtinProjectTemplateContent().name,
      builtin: true,
      version: BUILTIN_PROJECT_TEMPLATE_VERSION,
      status: "active" as const,
      projects: uses.get(BUILTIN_PROJECT_TEMPLATE_ID) ?? [],
      updated_at: null,
    },
    ...stored,
  ];
}

function detailIn(
  db: DatabaseSync,
  id: string,
): ProjectTemplateDetail | undefined {
  const summary = listIn(db).find((t) => t.id === id);
  if (!summary) return undefined;
  const versions: ProjectTemplateVersion[] = summary.builtin
    ? [builtinVersion()]
    : storedProjectTemplateVersions(db, id);
  return { ...summary, versions };
}

function versionIn(
  db: DatabaseSync,
  id: string,
  version?: number,
): ProjectTemplateVersion {
  const detail = detailIn(db, id);
  if (!detail) throw new ProjectTemplateError(`项目模板 ${id} 不存在`);
  const found =
    version === undefined
      ? detail.versions.at(-1)
      : detail.versions.find((v) => v.version === version);
  if (!found)
    throw new ProjectTemplateError(`项目模板 ${id} 没有版本 ${version}`);
  return found;
}

export function listProjectTemplates(store: Store): ProjectTemplateSummary[] {
  return store.uow.read(() => listIn(store.database));
}

/**
 * C-1044: the templates a new project may start from. A switched-off
 * template is left out here and refused by `applyProjectTemplate`.
 */
export function projectTemplateChoices(store: Store): ProjectTemplateSummary[] {
  return listProjectTemplates(store).filter((t) => t.status === "active");
}

export function projectTemplateDetail(
  store: Store,
  id: string,
): ProjectTemplateDetail | undefined {
  return store.uow.read(() => detailIn(store.database, id));
}

/** One version (latest when omitted); throws when the template or version is missing. */
export function projectTemplateVersion(
  store: Store,
  id: string,
  version?: number,
): ProjectTemplateVersion {
  return store.uow.read(() => versionIn(store.database, id, version));
}

function author(actor: Actor): string {
  if (!isAdminActor(actor))
    throw new ProjectTemplateError("只有人能管理项目模板");
  return `human:${actor.member_id}`;
}

function checked(value: unknown): ProjectTemplateContent {
  const result = validateProjectTemplateContent(value);
  if (!result.ok) throw new ProjectTemplateError(result.error.message);
  // Roles from the default pack must exist in this release.
  const cards = validateProjectTemplateCardTemplates(
    result.value.card_templates.custom,
    resolveTemplateRoles(result.value),
  );
  if (!cards.ok) throw new ProjectTemplateError(cards.error.message);
  return result.value;
}

/** Full role definitions of a template, default-pack roles resolved now. */
export function resolveTemplateRoles(
  content: Pick<ProjectTemplateContent, "roles">,
): RoleDefinition[] {
  return content.roles.map((role: ProjectTemplateRole) => {
    if (role.source === "definition") return role.definition;
    if (!isDefaultRoleId(role.role_id))
      throw new ProjectTemplateError(
        `默认角色包里没有角色 ${role.role_id}；改用 source: definition 写完整定义`,
      );
    return defaultRoleDefinition(role.role_id, {
      harness: role.harness,
      launch_profile_ref: role.launch_profile_ref,
    });
  });
}

export type ProjectTemplateSource =
  | { readonly kind: "blank" }
  | {
      readonly kind: "template";
      readonly id: string;
      readonly version?: number;
    }
  | {
      readonly kind: "project";
      readonly project_id: string;
      /** Read from the project's check workflow by the caller; see `readCheckCommands`. */
      readonly check_commands?: Partial<
        Record<ProjectTemplateCheckStep, string>
      >;
    };

/** Create version 1 of a new template. */
export function createProjectTemplate(
  store: Store,
  actor: Actor,
  input: {
    readonly id: string;
    readonly name?: string;
    readonly source: ProjectTemplateSource;
    readonly now: string;
  },
): ProjectTemplateVersion {
  const created_by = author(actor);
  if (!validProjectTemplateId(input.id))
    throw new ProjectTemplateError(
      "模板编号只能含小写字母、数字和短横线，最长 64 个字符",
    );
  return store.uow.run((tx) => {
    if (
      input.id === BUILTIN_PROJECT_TEMPLATE_ID ||
      storedProjectTemplate(store.database, input.id)
    )
      throw new ProjectTemplateError(`项目模板 ${input.id} 已存在`);
    let content: ProjectTemplateContent;
    let origin: ProjectTemplateOrigin;
    const source = input.source;
    if (source.kind === "template") {
      const from = versionIn(store.database, source.id, source.version);
      content = { ...from.content, name: `${from.content.name}（副本）` };
      origin = {
        kind: "template",
        template_id: from.template_id,
        version: from.version,
      };
    } else if (source.kind === "project") {
      const project = store.getProject(source.project_id);
      if (!project)
        throw new ProjectTemplateError(`项目 ${source.project_id} 不存在`);
      content = projectTemplateFromProject(
        tx,
        source.project_id,
        project.name,
        source.check_commands,
      );
      origin = { kind: "project", project_id: source.project_id };
    } else {
      content = {
        name: input.id,
        description: "",
        roles: [],
        preferences: {},
        card_templates: { custom: [], human: ["story"] },
        check_commands: { ...BLANK_CHECK_COMMANDS },
        machines: ["local"],
      };
      origin = { kind: "blank" };
    }
    const entry = {
      template_id: input.id,
      version: 1,
      content: checked({
        ...content,
        ...(input.name === undefined ? {} : { name: input.name }),
      }),
      origin,
      created_at: input.now,
      created_by,
    };
    insertProjectTemplateVersion(store.database, entry);
    return entry;
  });
}

/** Save an edit as the next version. The built-in template only copies. */
export function updateProjectTemplate(
  store: Store,
  actor: Actor,
  input: {
    readonly id: string;
    readonly content: unknown;
    /** Refuse when someone else saved meanwhile. */
    readonly expected_version?: number;
    readonly now: string;
  },
): ProjectTemplateVersion {
  const created_by = author(actor);
  if (input.id === BUILTIN_PROJECT_TEMPLATE_ID)
    throw new ProjectTemplateError("内置模板不能修改，请先复制成新模板");
  const content = checked(input.content);
  return store.uow.run(() => {
    if (!storedProjectTemplate(store.database, input.id))
      throw new ProjectTemplateError(`项目模板 ${input.id} 不存在`);
    const latest = storedProjectTemplateVersions(store.database, input.id).at(
      -1,
    );
    const current = latest?.version ?? 0;
    if (
      input.expected_version !== undefined &&
      input.expected_version !== current
    )
      throw new ProjectTemplateError(
        `项目模板 ${input.id} 已有新版本 ${current}，请在它的基础上修改`,
      );
    if (latest && JSON.stringify(latest.content) === JSON.stringify(content))
      throw new ProjectTemplateError("内容没有变化，未生成新版本");
    const entry = {
      template_id: input.id,
      version: current + 1,
      content,
      origin: { kind: "edit" } as const,
      created_at: input.now,
      created_by,
    };
    insertProjectTemplateVersion(store.database, entry);
    return entry;
  });
}

/** Switch a template on or off; an inactive one is not offered for new projects. */
export function setProjectTemplateStatus(
  store: Store,
  actor: Actor,
  input: {
    readonly id: string;
    readonly status: "active" | "inactive";
    readonly now: string;
  },
): void {
  author(actor);
  if (input.id === BUILTIN_PROJECT_TEMPLATE_ID)
    throw new ProjectTemplateError("内置模板始终启用");
  store.uow.run(() => {
    if (!storedProjectTemplate(store.database, input.id))
      throw new ProjectTemplateError(`项目模板 ${input.id} 不存在`);
    setStoredProjectTemplateStatus(
      store.database,
      input.id,
      input.status,
      input.now,
    );
  });
}

const LIFECYCLE_KEYS = ["version", "status", "builtin"];
function cardDefinition(template: CardTemplate): CardTemplateDefinition {
  return Object.fromEntries(
    Object.entries(template).filter(([key]) => !LIFECYCLE_KEYS.includes(key)),
  ) as unknown as CardTemplateDefinition;
}

/**
 * A template with the project's current setup: active roles (full
 * definitions), non-authorization preferences, active custom card templates
 * and the templates people may open. Authorization preferences stay behind.
 */
export function projectTemplateFromProject(
  tx: StoreTransactionContext,
  project: ProjectId,
  name: string,
  checkCommands: Partial<Record<ProjectTemplateCheckStep, string>> = {},
): ProjectTemplateContent {
  const roles = [
    ...new Map(
      listRoleVersions(tx, project).map((role) => [role.role_id, role]),
    ).values(),
  ].filter((role) => role.status !== "inactive");
  const state = loadCommandState(tx, project);
  const source = projectPreferences(state);
  const preferences = Object.fromEntries(
    PROJECT_TEMPLATE_PREFERENCE_KEYS.flatMap((key) =>
      source[key] === undefined ? [] : [[key, source[key]]],
    ),
  ) as ProjectTemplatePreferences;
  const custom = [
    ...new Set((state.card_templates ?? []).map((template) => template.id)),
  ]
    .filter((id) => !builtinCardTemplateVersions.some((t) => t.id === id))
    .flatMap((id) => {
      const latest = latestCardTemplate(state.card_templates ?? [], id);
      return latest && !latest.builtin && latest.status === "active"
        ? [cardDefinition(latest)]
        : [];
    });
  return {
    name,
    description: "",
    roles: roles.map((role) => {
      const { version, status: _status, ...definition } = role;
      return {
        role_id: role.role_id,
        source: "definition" as const,
        definition,
        origin: { project_id: project, version },
      };
    }),
    preferences,
    card_templates: { custom, human: [...humanCardTemplates(source)] },
    check_commands: { ...GENERIC_CHECK_COMMANDS, ...checkCommands },
    machines: ["local"],
  };
}

/**
 * C-1044: the source for saving a project as a template, with the six check
 * commands read from its baseline workflow (the GitHub executor's, else the
 * default path). Shared by the CLI and Workbench; `notes` says which steps
 * keep the generic command.
 */
export async function projectTemplateSourceFromProject(
  store: Store,
  project_id: string,
  gate: ProjectMergeGate | undefined,
): Promise<{
  readonly source: ProjectTemplateSource;
  readonly notes: readonly string[];
}> {
  const record = store.getProject(project_id);
  if (!record) throw new ProjectTemplateError(`项目 ${project_id} 不存在`);
  const executor = gate?.status === "enabled" ? gate.executor : undefined;
  const workflow =
    executor?.type === "github"
      ? executor.workflow
      : ".github/workflows/cardigan-check.yml";
  const read = record.repo_path
    ? await readCheckCommands({
        repository: record.repo_path,
        branch: record.base_branch ?? "main",
        workflow,
      })
    : { commands: {}, missing: PROJECT_TEMPLATE_CHECK_STEPS };
  return {
    source: { kind: "project", project_id, check_commands: read.commands },
    notes: read.missing.length
      ? [
          `基线的 ${workflow} 里没读到这几步，沿用通用命令：${read.missing.join("、")}`,
        ]
      : [],
  };
}

const run = promisify(execFile);

/**
 * The six commands of a project's check workflow on its baseline, read with
 * git from the local checkout. Steps not found are left out (the caller keeps
 * the generic command); `missing` lists them.
 */
export async function readCheckCommands(input: {
  readonly repository: string;
  readonly branch: string;
  readonly workflow: string;
}): Promise<{
  readonly commands: Partial<Record<ProjectTemplateCheckStep, string>>;
  readonly missing: readonly ProjectTemplateCheckStep[];
}> {
  const none = { commands: {}, missing: [...PROJECT_TEMPLATE_CHECK_STEPS] };
  // Only plain names reach git: never let a value become an option.
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(input.branch) ||
    input.branch.includes("..") ||
    !/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(input.workflow)
  )
    return none;
  let text: string;
  try {
    text = (
      await run(
        "git",
        [
          "-C",
          input.repository,
          "cat-file",
          "blob",
          `refs/heads/${input.branch}:${input.workflow}`,
        ],
        { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      )
    ).stdout;
  } catch {
    return none;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return none;
  }
  const commands: Partial<Record<ProjectTemplateCheckStep, string>> = {};
  const jobs =
    parsed && typeof parsed === "object"
      ? (parsed as { jobs?: unknown }).jobs
      : undefined;
  for (const job of jobs && typeof jobs === "object"
    ? Object.values(jobs)
    : []) {
    const steps = (job as { steps?: unknown })?.steps;
    for (const step of Array.isArray(steps) ? steps : []) {
      const name = (step as { name?: unknown })?.name;
      const command = (step as { run?: unknown })?.run;
      if (
        typeof name === "string" &&
        (PROJECT_TEMPLATE_CHECK_STEPS as readonly string[]).includes(name) &&
        typeof command === "string" &&
        commands[name as ProjectTemplateCheckStep] === undefined
      )
        commands[name as ProjectTemplateCheckStep] = command.trim();
    }
  }
  return {
    commands,
    missing: PROJECT_TEMPLATE_CHECK_STEPS.filter(
      (step) => commands[step] === undefined,
    ),
  };
}

export interface ProjectTemplateApplication {
  readonly template_id: string;
  readonly version: number;
  readonly copied_roles: readonly string[];
  /** Already in the project; left unchanged. */
  readonly kept_roles: readonly string[];
  readonly preferences: readonly string[];
  readonly card_templates: readonly string[];
}

/**
 * Copy one template version into a project, in one transaction: roles the
 * project does not have yet, the template's preferences (authorization
 * preferences are never part of a template, so they keep the project's
 * defaults), custom card templates and the templates people may open. The
 * project records the version; later versions never reach it.
 */
export function applyProjectTemplate(
  store: Store,
  actor: Actor,
  input: {
    readonly project: ProjectId;
    readonly template_id: string;
    readonly version?: number;
    /** Launch profiles of this host; every copied role must use one. */
    readonly launch_profiles: ReadonlySet<string> | undefined;
    readonly merge_gate_enabled: boolean;
    readonly now: string;
  },
): ProjectTemplateApplication {
  const applied_by = author(actor);
  return store.uow.run((tx) => {
    if (!store.getProject(input.project))
      throw new ProjectTemplateError(`项目 ${input.project} 不存在`);
    const detail = detailIn(store.database, input.template_id);
    if (!detail)
      throw new ProjectTemplateError(`项目模板 ${input.template_id} 不存在`);
    if (detail.status === "inactive")
      throw new ProjectTemplateError(`项目模板 ${input.template_id} 已停用`);
    const template = versionIn(
      store.database,
      input.template_id,
      input.version,
    );
    const previous = projectTemplateUses(store.database).find(
      (use) => use.project_id === input.project,
    );
    if (
      previous &&
      (previous.template_id !== template.template_id ||
        previous.template_version !== template.version)
    )
      throw new ProjectTemplateError(
        `项目 ${input.project} 已按项目模板 ${previous.template_id} 第 ${previous.template_version} 版建立`,
      );
    const content = template.content;
    const ports = { clock: { now: () => input.now }, ids: tx.ids };
    const existing = new Set(
      listRoleVersions(tx, input.project).map((role) => role.role_id),
    );
    const definitions = resolveTemplateRoles(content);
    const copied = definitions.filter((role) => !existing.has(role.role_id));
    if (copied.length && input.launch_profiles === undefined)
      throw new ProjectTemplateError(
        "读不了 launch.yaml，无法核对角色的启动配置，未套用模板",
      );
    const unknown = copied.filter(
      (role) => !input.launch_profiles?.has(role.launch_profile_ref),
    );
    if (unknown.length)
      throw new ProjectTemplateError(
        `launch.yaml 没有这些角色引用的启动配置，未套用模板：${unknown.map((role) => `${role.role_id}→${role.launch_profile_ref}`).join("、")}`,
      );
    for (const source of copied) {
      const result = copyRole(
        {
          project_id: input.project,
          roles: listRoleVersions(tx, input.project),
        },
        actor,
        { source, role_id: source.role_id },
        ports,
      );
      if (!result.ok)
        throw new ProjectTemplateError(
          `复制角色 ${source.role_id}：${result.error.message}`,
        );
      persistRoleEffect(tx, input.project, result.value);
    }

    const settings = { merge_gate_enabled: input.merge_gate_enabled };
    let state = loadCommandState(tx, input.project, settings);
    const open = content.card_templates.human;
    const before = projectPreferences(state);
    const preferences = setProjectPreferences(
      state,
      actor,
      {
        ...content.preferences,
        human_card_templates: Object.fromEntries([
          ...humanCardTemplates(before)
            .filter((id) => !open.includes(id))
            .map((id) => [id, false]),
          ...open.map((id) => [id, true]),
        ]),
      },
      ports,
    );
    if (!preferences.ok)
      throw new ProjectTemplateError(
        `设置项目偏好：${preferences.error.message}`,
      );
    persistEffect(tx, input.project, preferences.value);

    const added: string[] = [];
    for (const definition of content.card_templates.custom) {
      state = loadCommandState(tx, input.project, settings);
      if (latestCardTemplate(state.card_templates ?? [], definition.id))
        continue;
      const result = manageCardTemplate(
        state,
        actor,
        { action: "add", definition },
        ports,
      );
      if (!result.ok)
        throw new ProjectTemplateError(
          `卡片模板 ${definition.id}：${result.error.message}`,
        );
      persistEffect(tx, input.project, result.value);
      added.push(definition.id);
    }
    if (!previous)
      recordProjectTemplateUse(store.database, {
        project_id: input.project,
        template_id: template.template_id,
        template_version: template.version,
        applied_at: input.now,
        applied_by,
      });
    return {
      template_id: template.template_id,
      version: template.version,
      copied_roles: copied.map((role) => role.role_id),
      kept_roles: definitions
        .filter((role) => existing.has(role.role_id))
        .map((role) => role.role_id),
      preferences: Object.keys(content.preferences),
      card_templates: added,
    };
  });
}
