import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Actor,
  PROJECT_TEMPLATE_CHECK_STEPS,
  type ProjectId,
  type ProjectTemplateCheckStep,
  type ProjectTemplateContent,
} from "@cardigan/domain";
import {
  applyProjectTemplate,
  createProjectTemplate,
  listProjectTemplates,
  type ProjectTemplateApplication,
  ProjectTemplateError,
  type ProjectTemplateSource,
  type ProjectTemplateVersion,
  type ProjectTemplateVersionOrigin,
  projectTemplateDetail,
  readCheckCommands,
  setProjectTemplateStatus,
  updateProjectTemplate,
} from "@cardigan/host";
import { openStore, type Store } from "@cardigan/store";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { validProfileNames } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import {
  announceDataDir,
  humanActor,
  loadProjectMergeGate,
  systemClock,
} from "./host.js";
import type { CliIo } from "./io.js";
import { cliLaunchPaths } from "./paths.js";

/**
 * C-1039: `cardigan project-template` — manage the templates new projects
 * are created from. Writes are human-only (Token mode refuses the command).
 */

const USAGE = [
  "用法：",
  "  cardigan project-template list",
  "  cardigan project-template show <模板> [--version <n>] [--yaml]",
  "  cardigan project-template create <模板> [--name <名字>] [--from-template <模板> [--version <n>] | --from-project <项目>]",
  "  cardigan project-template update <模板> --file <模板.yaml>",
  "  cardigan project-template activate|deactivate <模板>",
  "  cardigan project-template apply <模板> --project <项目>    给还没套用模板的项目补套（project create --template 中途失败时用）",
  "通用：--data-dir <目录>。不带 --from-* 时从空白新建；show --yaml 输出可编辑的内容，改后用 update --file 保存为新版本。",
].join("\n");
const ACTIONS = [
  "list",
  "show",
  "create",
  "update",
  "activate",
  "deactivate",
  "apply",
] as const;
type Action = (typeof ACTIONS)[number];
const FLAGS: Record<Action, readonly string[]> = {
  list: [],
  show: ["version", "yaml"],
  create: ["name", "from-template", "from-project", "version"],
  update: ["file"],
  activate: [],
  deactivate: [],
  apply: ["project"],
};

export async function runProjectTemplateCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  const [action, ...rest] = args;
  const fail = (message: string): never => {
    throw new CliError(message, EXIT.usage, [USAGE]);
  };
  if (!(ACTIONS as readonly string[]).includes(action ?? ""))
    fail(`不认识的项目模板命令：${action}`);
  const verb = action as Action;
  const positions: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) {
      positions.push(token);
      continue;
    }
    const name = token.slice(2);
    if (name === "yaml" && FLAGS[verb].includes(name)) {
      flags.yaml = "true";
      continue;
    }
    const value = rest[++i];
    if (
      ![...FLAGS[verb], "data-dir"].includes(name) ||
      flags[name] !== undefined ||
      !value?.trim() ||
      value.startsWith("--")
    )
      fail(`不合法的参数：${token}`);
    flags[name] = value as string;
  }
  if (positions.length !== (verb === "list" ? 0 : 1))
    fail(verb === "list" ? "list 不接受位置参数" : "需要模板编号");
  const id = positions[0] as string;
  const version =
    flags.version === undefined ? undefined : Number(flags.version);
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
    fail("版本必须是正整数");
  if (
    flags["from-template"] !== undefined &&
    flags["from-project"] !== undefined
  )
    fail("--from-template 和 --from-project 只能选一个");
  if (verb === "create" && version !== undefined && !flags["from-template"])
    fail("--version 只和 --from-template 一起用");
  if (verb === "update" && flags.file === undefined) fail("update 需要 --file");
  if (verb === "apply" && flags.project === undefined)
    fail("apply 需要 --project");

  const dataDir = announceDataDir(io, flags["data-dir"]);
  const store = openStore({ dataDir });
  try {
    // Templates are global; the actor's project is not used.
    const actor = () => humanActor("project-templates" as ProjectId, store);
    const now = systemClock.now();
    try {
      switch (verb) {
        case "list":
          io.stdout(formatList(store));
          return EXIT.ok;
        case "show": {
          const detail = projectTemplateDetail(store, id);
          if (!detail) throw new ProjectTemplateError(`项目模板 ${id} 不存在`);
          const shown =
            version === undefined
              ? detail.versions.at(-1)
              : detail.versions.find((v) => v.version === version);
          if (!shown)
            throw new ProjectTemplateError(
              `项目模板 ${id} 没有版本 ${version}`,
            );
          io.stdout(
            flags.yaml
              ? stringifyYaml(shown.content).trimEnd()
              : formatDetail(detail, shown),
          );
          return EXIT.ok;
        }
        case "create": {
          const source = await templateSource(store, io, flags, dataDir);
          const created = createProjectTemplate(store, actor(), {
            id,
            ...(flags.name === undefined ? {} : { name: flags.name }),
            source: source.source,
            now,
          });
          io.stdout(
            [
              `已建项目模板 ${id}（${created.content.name}），第 1 版：${describeOrigin(created.origin)}`,
              ...source.notes,
            ].join("\n"),
          );
          return EXIT.ok;
        }
        case "update": {
          const path = resolve(io.cwd, flags.file as string);
          let content: unknown;
          try {
            content = parseYaml(await readFile(path, "utf8"));
          } catch (error) {
            throw new CliError(
              `读不了 ${path}：${error instanceof Error ? error.message : String(error)}`,
              EXIT.usage,
            );
          }
          const saved = updateProjectTemplate(store, actor(), {
            id,
            content,
            now,
          });
          io.stdout(`项目模板 ${id} 已保存为第 ${saved.version} 版`);
          return EXIT.ok;
        }
        case "activate":
        case "deactivate":
          setProjectTemplateStatus(store, actor(), {
            id,
            status: verb === "activate" ? "active" : "inactive",
            now,
          });
          io.stdout(
            `项目模板 ${id} 已${verb === "activate" ? "启用" : "停用"}`,
          );
          return EXIT.ok;
        case "apply": {
          const project = flags.project as ProjectId;
          if (!store.getProject(project))
            throw new CliError(`项目 ${project} 不存在`, EXIT.usage);
          const applied = await applyTemplateToProject(store, io, {
            project,
            template: id,
            actor: humanActor(project, store),
            dataDir,
          });
          io.stdout(formatTemplateApplication(project, applied));
          return EXIT.ok;
        }
      }
    } catch (error) {
      if (error instanceof ProjectTemplateError)
        throw new CliError(error.message, EXIT.usage);
      throw error;
    }
  } finally {
    store.close();
  }
}

async function templateSource(
  store: Store,
  io: CliIo,
  flags: Readonly<Record<string, string>>,
  dataDir: string,
): Promise<{ source: ProjectTemplateSource; notes: string[] }> {
  const fromTemplate = flags["from-template"];
  if (fromTemplate !== undefined)
    return {
      source: {
        kind: "template",
        id: fromTemplate,
        ...(flags.version === undefined
          ? {}
          : { version: Number(flags.version) }),
      },
      notes: [],
    };
  const project = flags["from-project"];
  if (project === undefined) return { source: { kind: "blank" }, notes: [] };
  const record = store.getProject(project);
  if (!record) throw new CliError(`项目 ${project} 不存在`, EXIT.usage);
  let workflow = ".github/workflows/cardigan-check.yml";
  try {
    const gate = await loadProjectMergeGate(store, project, io, dataDir);
    const executor = gate.status === "enabled" ? gate.executor : undefined;
    if (executor?.type === "github") workflow = executor.workflow;
  } catch {
    // Without a readable merge-gate.yaml, the template's default path.
  }
  const read = record.repo_path
    ? await readCheckCommands({
        repository: record.repo_path,
        branch: record.base_branch ?? "main",
        workflow,
      })
    : { commands: {}, missing: PROJECT_TEMPLATE_CHECK_STEPS };
  return {
    source: {
      kind: "project",
      project_id: project,
      check_commands: read.commands,
    },
    notes: read.missing.length
      ? [
          `基线的 ${workflow} 里没读到这几步，沿用通用命令：${read.missing.join("、")}`,
        ]
      : [],
  };
}

function formatList(store: Store): string {
  const rows = listProjectTemplates(store);
  return [
    "编号  名称  来源  版本  状态  在用项目",
    ...rows.map((t) =>
      [
        t.id,
        t.name,
        t.builtin ? "内置" : "自建",
        `第 ${t.version} 版`,
        t.status === "active" ? "启用" : "停用",
        `${t.projects.length} 个`,
      ].join("  "),
    ),
  ].join("\n");
}

function describeOrigin(origin: ProjectTemplateVersionOrigin): string {
  switch (origin.kind) {
    case "builtin":
      return "内置";
    case "blank":
      return "从空白新建";
    case "template":
      return `复制自项目模板 ${origin.template_id} 第 ${origin.version} 版`;
    case "project":
      return `从项目 ${origin.project_id} 另存`;
    case "edit":
      return "编辑";
  }
}

const list = (values: readonly string[]) =>
  values.length ? values.join("、") : "无";

function formatDetail(
  detail: NonNullable<ReturnType<typeof projectTemplateDetail>>,
  shown: ProjectTemplateVersion,
): string {
  const c: ProjectTemplateContent = shown.content;
  const { high_risk_paths, auto_security_paths, ...preferences } =
    c.preferences;
  return [
    `项目模板 ${detail.id}（${c.name}）：${detail.builtin ? "内置" : "自建"}，第 ${shown.version} 版${shown.version === detail.version ? "" : `（当前第 ${detail.version} 版）`}，${detail.status === "active" ? "启用" : "停用"}，在用项目 ${detail.projects.length} 个${detail.projects.length ? `：${list(detail.projects)}` : ""}`,
    ...(c.description ? [`说明：${c.description}`] : []),
    `角色 ${c.roles.length} 个：${list(
      c.roles.map((role) =>
        role.source === "default_pack"
          ? `${role.role_id}（默认角色包，${role.harness}/${role.launch_profile_ref}）`
          : `${role.role_id}（${role.origin ? `${role.origin.project_id} 第 ${role.origin.version} 版` : "完整定义"}，${role.definition.harness}/${role.definition.launch_profile_ref}）`,
      ),
    )}`,
    `流程偏好：${list(
      Object.entries(preferences).map(
        ([key, value]) => `${key}=${JSON.stringify(value)}`,
      ),
    )}`,
    `高危路径：${high_risk_paths ? list(high_risk_paths) : "未设（用系统默认）"}`,
    `安全路径：${auto_security_paths ? list(auto_security_paths) : "未设（用系统默认）"}`,
    `卡片模板：自定义 ${list(c.card_templates.custom.map((t) => t.id))}；人可开 ${list(c.card_templates.human)}`,
    "检查命令：",
    ...PROJECT_TEMPLATE_CHECK_STEPS.map(
      (step: ProjectTemplateCheckStep) =>
        `  ${step}: ${c.check_commands[step]}`,
    ),
    `默认机器：${list(c.machines)}`,
    "版本历史：",
    ...detail.versions.map(
      (v) =>
        `  第 ${v.version} 版  ${v.created_at ?? "-"}  ${v.created_by}  ${describeOrigin(v.origin)}`,
    ),
  ].join("\n");
}

/**
 * `project create --template`: apply one template to the just-created
 * project. Launch profiles and the merge gate are read like `copy-setup`.
 */
export async function applyTemplateToProject(
  store: Store,
  io: CliIo,
  input: {
    readonly project: ProjectId;
    readonly template: string;
    readonly actor: Actor;
    readonly dataDir: string;
  },
): Promise<ProjectTemplateApplication> {
  const profiles = (() => {
    try {
      return validProfileNames(cliLaunchPaths(io, input.dataDir));
    } catch {
      return undefined;
    }
  })();
  const gate = await loadProjectMergeGate(
    store,
    input.project,
    io,
    input.dataDir,
  );
  try {
    return applyProjectTemplate(store, input.actor, {
      project: input.project,
      template_id: input.template,
      launch_profiles: profiles,
      merge_gate_enabled: gate.status !== "disabled",
      now: systemClock.now(),
    });
  } catch (error) {
    if (error instanceof ProjectTemplateError)
      throw new CliError(error.message, EXIT.usage);
    throw error;
  }
}

export function formatTemplateApplication(
  project: string,
  result: ProjectTemplateApplication,
): string {
  return [
    `已按项目模板 ${result.template_id} 第 ${result.version} 版设置项目 ${project}：`,
    `  角色 ${result.copied_roles.length} 个：${list(result.copied_roles)}`,
    ...(result.kept_roles.length
      ? [`  项目已有、未覆盖的角色：${list(result.kept_roles)}`]
      : []),
    `  项目偏好：${list(result.preferences)}；授权类保持新项目默认，需要时由人设置`,
    ...(result.card_templates.length
      ? [`  自定义卡片模板：${list(result.card_templates)}`]
      : []),
  ].join("\n");
}
